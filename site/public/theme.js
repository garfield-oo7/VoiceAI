// The page's theme, before it paints: a classic script in <head>, so the Content-Security-Policy needs no inline
// script. The main page also has the theme control, which this wires up once the document is parsed.
(() => {
  const key = "sidekick.theme";
  const themes = ["system", "light", "dark"];
  const system = matchMedia("(prefers-color-scheme: dark)");
  const override = new URLSearchParams(location.search).get("theme");
  let saved;
  try { saved = localStorage.getItem(key); } catch {}
  let preference = [override, saved].find((theme) => themes.includes(theme)) || "system";

  function applyTheme() {
    const theme = preference === "system" ? (system.matches ? "dark" : "light") : preference;
    document.documentElement.dataset.theme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = theme === "dark" ? "#171918" : "#ffffff";
  }

  applyTheme();
  system.addEventListener("change", applyTheme);
  document.addEventListener("DOMContentLoaded", () => {
    const control = document.querySelector(".theme");
    if (!control) return;
    control.querySelector('input[value="' + preference + '"]').checked = true;
    control.addEventListener("change", (event) => {
      preference = event.target.value;
      try { localStorage.setItem(key, preference); } catch {}
      applyTheme();
    });
  });
})();
