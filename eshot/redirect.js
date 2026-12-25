(function () {
  try {
    var target = new URL("./eshot/", window.location.href);
    target.search = window.location.search || "";
    target.hash = window.location.hash || "";
    window.location.replace(target.toString());
  } catch (_e) {
    window.location.replace("eshot/" + (window.location.search || "") + (window.location.hash || ""));
  }
})();
