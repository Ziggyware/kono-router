// Pre-paint theme boot: runs synchronously in <head> before any CSS
// applies, so the first frame already carries the saved theme.
try {
  const t = JSON.parse(localStorage.getItem("nk.theme") || '"auto"');
  if (["light", "dark"].includes(t)) document.documentElement.dataset.theme = t;
  else if (t === "auto" && matchMedia("(prefers-color-scheme: light)").matches)
    document.documentElement.dataset.theme = "light";
} catch { /* storage unavailable: default theme */ }
