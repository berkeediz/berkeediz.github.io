(() => {
  "use strict";

  const FALLBACK_INDEX = [
    { page: "index.html", anchor: "", module: "Genel Bakış", title: "SAP2000 Rehberi ve Yol Haritası", text: "TBDY 2018 ve TS 500 uyumlu yedi modüllü yapısal analiz rehberi, kN-m-C birim sistemi." },
    { page: "01-giris-ve-arayuz.html", anchor: "ekran-duzeni", module: "01. Giriş ve Arayüz", title: "Ekran Düzeni ve Çalışma Alanı", text: "Ana menü, 3-D View, X-Y Plan, durum çubuğu, Define Draw Select Assign Analyze Display Design." },
    { page: "01-giris-ve-arayuz.html", anchor: "birim-sistemleri", module: "01. Giriş ve Arayüz", title: "Birim Sistemleri (kN, m, C)", text: "kN-m-C standart SI birim sistemi, N-mm-C MPa girişi, kutularda dört işlem." },
    { page: "01-giris-ve-arayuz.html", anchor: "grid-ayarlari", module: "01. Giriş ve Arayüz", title: "Koordinat ve Aks (Grid) Ayarları", text: "Grid Only, Edit Grid Data, Ordinates vs Spacing, Bubble Size, Glue to Grid Lines." },
    { page: "01-giris-ve-arayuz.html", anchor: "global-lokal-eksenler", module: "01. Giriş ve Arayüz", title: "Global ve Lokal Eksenler (1-2-3)", text: "Global X Y Z, lokal RGB 1 Kırmızı 2 Yeşil 3 Camgöbeği, P V2 M3, Shell M11 M22." },
    { page: "02-malzeme-ve-kesit.html", anchor: "malzeme-tanimlama", module: "02. Malzeme ve Kesit", title: "Beton ve Çelik Malzeme Tanımlama", text: "TS 500 C25 C30 C35, Ec = 3250 sqrt(fck)+14000, B420C, S275, S355, Mass per Unit Volume." },
    { page: "02-malzeme-ve-kesit.html", anchor: "frame-kesitleri", module: "02. Malzeme ve Kesit", title: "Çerçeve (Frame) Kesit Özellikleri", text: "Kiriş K30x50, kolon C40x60, Depth t3 Width t2, Euro.pro IPE HEA HEB." },
    { page: "02-malzeme-ve-kesit.html", anchor: "shell-kesitleri", module: "02. Malzeme ve Kesit", title: "Kabuk (Shell) Kesit Özellikleri", text: "Shell-Thin döşeme, Shell-Thick perde ve radye plak, Membrane farkı." },
    { page: "02-malzeme-ve-kesit.html", anchor: "rijitlik-carpanlari", module: "02. Malzeme ve Kesit", title: "Etkin Kesit Rijitlik Çarpanları (TBDY 2018 Tablo 4.2)", text: "Property Modifiers: kiriş 0.35, kolon 0.70, perde 0.50/0.25, döşeme 0.25, bağ kirişi 0.15." },
    { page: "03-modelleme-temelleri.html", anchor: "cizim-araclari", module: "03. Modelleme Temelleri", title: "Çizim ve Düzenleme Araçları", text: "Draw Frame, Quick Draw, Draw Poly Area, Replicate Ctrl+R, Divide Frames, Extrude." },
    { page: "03-modelleme-temelleri.html", anchor: "mesnetler", module: "03. Modelleme Temelleri", title: "Mesnet Koşulları (Joint Restraints)", text: "Ankastre Fixed, Sabit Mafsal Pinned, Hareketli Roller, elastik zemin yayları Springs." },
    { page: "03-modelleme-temelleri.html", anchor: "moment-release", module: "03. Modelleme Temelleri", title: "Moment Release (Mafsal Atama)", text: "Frame Releases, Moment 3-3 M33 mafsal atama, tali kiriş, çapraz, Torsion uyarısı." },
    { page: "03-modelleme-temelleri.html", anchor: "rijit-diyafram", module: "03. Modelleme Temelleri", title: "Rijit Diyafram (Rigid Diaphragm)", text: "Joint Constraints Diaphragm, her Z kotuna ayrı diyafram, A2 boşluklu döşeme yarı-rijit." },
    { page: "03-modelleme-temelleri.html", anchor: "meshleme", module: "03. Modelleme Temelleri", title: "Sonlu Eleman Meshleme Mantığı", text: "Automatic Area Mesh, Automatic Frame Mesh, Divide Areas, Auto Edge Constraints, aspect ratio." },
    { page: "04-yuk-tanimlari-ve-kombinasyonlar.html", anchor: "yuk-tipleri", module: "04. Yük Tanımları ve Kombinasyonlar", title: "Yük Tipleri (G, Q, S, W, E)", text: "Load Patterns, Dead Super Dead Live Snow Wind Quake, Self Weight Multiplier yalnızca bir kez 1." },
    { page: "04-yuk-tanimlari-ve-kombinasyonlar.html", anchor: "mass-source", module: "04. Yük Tanımları ve Kombinasyonlar", title: "Kütle Kaynağı (Mass Source)", text: "Specified Load Patterns 1.0 G + n Q, TBDY 2018 Tablo 4.3 n=0.30/0.60/0.80, Include Lateral Mass." },
    { page: "04-yuk-tanimlari-ve-kombinasyonlar.html", anchor: "yuk-kombinasyonlari", module: "04. Yük Tanımları ve Kombinasyonlar", title: "Temel Yük Kombinasyonları", text: "TS 500 1.4G+1.6Q, TBDY 2018 G+Q+0.2S+EdH+0.3EdZ, 0.9G, %100+%30 kuralı, Envelope." },
    { page: "05-analiz-ayarlari.html", anchor: "analiz-serbestlikleri", module: "05. Analiz Ayarları", title: "Analiz Serbestlik Dereceleri", text: "Set Analysis Options: Space Frame, Plane Frame, Plane Truss." },
    { page: "05-analiz-ayarlari.html", anchor: "modal-analiz", module: "05. Analiz Ayarları", title: "Modal Analiz Ayarları (Eigen / Ritz)", text: "Eigen vs Ritz, mod sayısı 3N, TBDY 2018 %95 etkin kütle katılımı SumUX SumUY." },
    { page: "05-analiz-ayarlari.html", anchor: "dogrusal-statik", module: "05. Analiz Ayarları", title: "Doğrusal Statik Analiz", text: "Static Linear analiz durumları ve P-Delta başlangıç rijitliği." },
    { page: "05-analiz-ayarlari.html", anchor: "tepki-spektrumu", module: "05. Analiz Ayarları", title: "Tepki Spektrumu (Response Spectrum)", text: "AFAD TDTH SDS SD1 TA TB TL=6s, CQC, %5 sönüm, Scale Factor g=9.80665, Ra(T), %5 dışmerkezlik." },
    { page: "05-analiz-ayarlari.html", anchor: "p-delta", module: "05. Analiz Ayarları", title: "P-Delta Ayarları", text: "Nonlinear Static P-Delta ön yükleme, Stiffness at end of nonlinear case, teta II." },
    { page: "06-sonuc-okuma-ve-kontroller.html", anchor: "fiziksel-dogrulama", module: "06. Sonuç Okuma ve Kontroller", title: "İlk Fiziksel Doğrulama", text: "Base Reactions FZ, F6 Deformed Shape animasyon, T1 periyot kontrolü." },
    { page: "06-sonuc-okuma-ve-kontroller.html", anchor: "kuvvet-diyagramlari", module: "06. Sonuç Okuma ve Kontroller", title: "İç Kuvvet Diyagramlarını Okuma", text: "F8 Frame P V2 M3, Shell M11 M22 F11, perde için Section Cut." },
    { page: "06-sonuc-okuma-ve-kontroller.html", anchor: "taban-kesme", module: "06. Sonuç Okuma ve Kontroller", title: "Taban Kesme Kuvveti (β·VtE)", text: "Base Reactions FX FY, TBDY 2018 beta=0.80/0.90 alt sınır ve ölçek büyütme katsayısı." },
    { page: "06-sonuc-okuma-ve-kontroller.html", anchor: "goreli-kat-otelemesi", module: "06. Sonuç Okuma ve Kontroller", title: "Etkin Göreli Kat Ötelemesi", text: "TBDY 2018 Bölüm 4.9.1, lambda*(delta_max/h_i) <= 0.008 kappa veya 0.016 kappa." },
    { page: "06-sonuc-okuma-ve-kontroller.html", anchor: "burulma-duzensizligi", module: "06. Sonuç Okuma ve Kontroller", title: "Burulma Düzensizliği (ηbi)", text: "TBDY 2018 A1 burulma düzensizliği eta_bi > 1.2, Dbi ek dışmerkezlik büyütme." },
    { page: "06-sonuc-okuma-ve-kontroller.html", anchor: "kesit-tasarimi", module: "06. Sonuç Okuma ve Kontroller", title: "Kesit Tasarımı Kontrolleri", text: "Concrete/Steel Frame Design, D/C oranı, P-M-M, TBDY 2018 ek süneklik kontrolleri." },
    { page: "07-pratik-ipuclari-ve-hatalar.html", anchor: "sik-hatalar", module: "07. Pratik İpuçları ve Hatalar", title: "Sık Alınan Uyarılar ve Çözüm Matrisi", text: "Instability tekillik, ill-conditioned, Lost accuracy digits, Zero stiffness, Negative eigenvalue, .LOG." },
    { page: "07-pratik-ipuclari-ve-hatalar.html", anchor: "kontrol-listesi", module: "07. Pratik İpuçları ve Hatalar", title: "Analiz Öncesi Kontrol Listesi ve .$2k", text: "Check Model, 10 maddelik denetim, .sdb ve .$2k/.s2k kurtarma." },
    { page: "07-pratik-ipuclari-ve-hatalar.html", anchor: "klavye-kisayollari", module: "07. Pratik İpuçları ve Hatalar", title: "Aranabilir Klavye Kısayolları Tablosu", text: "F2 F3 F4 F5 F6 F7 F8 F9, Ctrl+E Ctrl+J Ctrl+R Ctrl+M Ctrl+T, Shift+F6." }
  ];

  const TR_MAP = {
    "ç": "c", "Ç": "c",
    "ğ": "g", "Ğ": "g",
    "ı": "i", "I": "i", "İ": "i",
    "ö": "o", "Ö": "o",
    "ş": "s", "Ş": "s",
    "ü": "u", "Ü": "u"
  };

  function normalize(str) {
    if (!str) return "";
    return String(str)
      .replace(/[çÇğĞıIİöÖşŞüÜ]/g, (ch) => TR_MAP[ch] || ch)
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function highlightText(text, rawTokens) {
    let safe = escapeHtml(text);
    const tokens = rawTokens.filter((t) => t.length >= 2);
    if (!tokens.length) return safe;
    const escapedTokens = tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    try {
      const re = new RegExp("(" + escapedTokens.join("|") + ")", "gi");
      safe = safe.replace(re, "<mark>$1</mark>");
    } catch (_) {
      return safe;
    }
    return safe;
  }

  function loadIndex() {
    if (window.location.protocol === "file:") {
      return Promise.resolve(FALLBACK_INDEX);
    }
    return fetch("search-index.json", { cache: "default" })
      .then((res) => (res.ok ? res.json() : FALLBACK_INDEX))
      .then((data) => (Array.isArray(data) && data.length ? data : FALLBACK_INDEX))
      .catch(() => FALLBACK_INDEX);
  }

  function tokenMatches(haystack, tok) {
    if (haystack.indexOf(tok) !== -1) return 2;
    // Turkish inflectional suffix tolerance (e.g. "carpani" -> "carpan", "duzensizligi" -> "duzensizli")
    if (tok.length >= 6 && haystack.indexOf(tok.slice(0, -1)) !== -1) return 1;
    if (tok.length >= 7 && haystack.indexOf(tok.slice(0, -2)) !== -1) return 1;
    return 0;
  }

  function scoreItem(item, queryNorm, tokens) {
    const titleNorm = normalize(item.title);
    const moduleNorm = normalize(item.module);
    const textNorm = normalize(item.text);
    const combined = titleNorm + " " + moduleNorm + " " + textNorm;

    for (let i = 0; i < tokens.length; i++) {
      if (!tokenMatches(combined, tokens[i])) return 0;
    }

    let score = 0;
    if (titleNorm.indexOf(queryNorm) !== -1) score += 20;
    if (moduleNorm.indexOf(queryNorm) !== -1) score += 10;
    if (textNorm.indexOf(queryNorm) !== -1) score += 6;
    tokens.forEach((tok) => {
      score += tokenMatches(titleNorm, tok) * 4;
      score += tokenMatches(moduleNorm, tok) * 2;
      score += tokenMatches(textNorm, tok) * 1;
    });
    return score;
  }

  function bindSearchBox(container, indexData, isSidebar) {
    const input = container.querySelector(".sap-search-input");
    const clearBtn = container.querySelector(".sap-search-clear");
    const resultsEl = container.querySelector(".sap-search-results");
    if (!input || !resultsEl) return;

    function filterSidebarLinks(queryNorm) {
      if (!isSidebar) return;
      const sidebar = document.getElementById("quarto-sidebar");
      if (!sidebar) return;
      const links = sidebar.querySelectorAll(".sidebar-item .sidebar-link");
      links.forEach((link) => {
        const li = link.closest(".sidebar-item");
        if (!li || li.classList.contains("sidebar-item-section")) return;
        if (!queryNorm) {
          li.style.display = "";
          return;
        }
        const href = (link.getAttribute("href") || "").split("/").pop();
        const linkTextNorm = normalize(link.textContent);
        const matchedInIndex = indexData.some(
          (item) =>
            item.page === href &&
            scoreItem(item, queryNorm, queryNorm.split(" ").filter(Boolean)) > 0
        );
        li.style.display =
          linkTextNorm.indexOf(queryNorm) !== -1 || matchedInIndex ? "" : "none";
      });
    }

    function render() {
      const raw = input.value.trim();
      const queryNorm = normalize(raw);
      if (clearBtn) {
        clearBtn.classList.toggle("visible", raw.length > 0);
      }
      filterSidebarLinks(queryNorm);

      if (queryNorm.length < 2) {
        resultsEl.innerHTML = "";
        resultsEl.classList.remove("open");
        return;
      }

      const tokens = queryNorm.split(" ").filter(Boolean);
      const rawTokens = raw.split(/\s+/).filter(Boolean);

      const matches = indexData
        .map((item) => ({ item, score: scoreItem(item, queryNorm, tokens) }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 12);

      if (!matches.length) {
        resultsEl.innerHTML =
          '<div class="sap-search-empty">"' +
          escapeHtml(raw) +
          '" için eşleşen konu bulunamadı.</div>';
        resultsEl.classList.add("open");
        return;
      }

      const header =
        '<div class="sap-search-meta">' +
        matches.length +
        " eşleşen başlık / bölüm</div>";

      const rows = matches
        .map(({ item }) => {
          const href = item.anchor ? item.page + "#" + item.anchor : item.page;
          return (
            '<a class="sap-search-item" href="' +
            escapeHtml(href) +
            '">' +
            '<span class="sap-search-item-section">' +
            escapeHtml(item.module) +
            "</span>" +
            '<span class="sap-search-item-title">' +
            highlightText(item.title, rawTokens) +
            "</span>" +
            '<span class="sap-search-item-snippet">' +
            highlightText(item.text, rawTokens) +
            "</span>" +
            "</a>"
          );
        })
        .join("");

      resultsEl.innerHTML = header + rows;
      resultsEl.classList.add("open");
    }

    input.addEventListener("input", render);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        input.value = "";
        render();
        input.blur();
      }
    });

    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        input.value = "";
        render();
        input.focus();
      });
    }
  }

  function injectSidebarSearch(indexData) {
    const menuContainer = document.querySelector(
      "#quarto-sidebar .sidebar-menu-container"
    );
    if (!menuContainer || menuContainer.querySelector(".sap-search-box")) return;

    const wrapper = document.createElement("div");
    wrapper.className = "sap-search-box";
    wrapper.setAttribute("data-sap-search", "sidebar");
    wrapper.innerHTML =
      '<label class="sap-search-label" for="sap-sidebar-search-input">Rehberde Ara</label>' +
      '<div class="sap-search-input-wrap">' +
      '<input id="sap-sidebar-search-input" class="sap-search-input" type="search" placeholder="Başlık veya terim filtrele..." autocomplete="off" aria-label="SAP2000 rehberinde ara">' +
      '<button type="button" class="sap-search-clear" aria-label="Aramayı temizle">×</button>' +
      "</div>" +
      '<div class="sap-search-results" role="region" aria-live="polite"></div>';

    menuContainer.insertBefore(wrapper, menuContainer.firstChild);
    bindSearchBox(wrapper, indexData, true);
  }

  function initShortcutFilter() {
    const searchInput = document.getElementById("sap-shortcut-search");
    const table = document.getElementById("sap-shortcut-table");
    const countEl = document.getElementById("sap-shortcut-count");
    const pills = document.querySelectorAll(".sap-filter-pill");
    if (!searchInput || !table) return;

    const rows = Array.from(table.querySelectorAll("tbody tr"));
    let activeCat = "all";

    function applyFilter() {
      const q = normalize(searchInput.value);
      let visible = 0;
      rows.forEach((row) => {
        const cat = row.getAttribute("data-cat") || "all";
        const catMatch = activeCat === "all" || cat === activeCat;
        const textMatch = !q || normalize(row.textContent).indexOf(q) !== -1;
        const show = catMatch && textMatch;
        row.style.display = show ? "" : "none";
        if (show) visible++;
      });
      if (countEl) {
        countEl.textContent =
          "Toplam " +
          rows.length +
          " kısayoldan " +
          visible +
          " tanesi gösteriliyor.";
      }
    }

    searchInput.addEventListener("input", applyFilter);
    pills.forEach((pill) => {
      pill.addEventListener("click", () => {
        pills.forEach((p) => p.classList.remove("active"));
        pill.classList.add("active");
        activeCat = pill.getAttribute("data-cat") || "all";
        applyFilter();
      });
    });

    applyFilter();
  }

  function init() {
    initShortcutFilter();
    loadIndex().then((indexData) => {
      injectSidebarSearch(indexData);
      document
        .querySelectorAll('.sap-search-box[data-sap-search="inline"]')
        .forEach((box) => bindSearchBox(box, indexData, false));
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
