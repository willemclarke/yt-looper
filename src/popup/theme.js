// Light or dark. The popup follows the system until the header button is used;
// after that the choice is remembered. Loaded in <head> so the first paint is right.
(() => {
  const KEY = "ytlooper:theme";
  const system = matchMedia("(prefers-color-scheme: dark)");
  const root = document.documentElement;
  const chosen = () => {
    const v = localStorage.getItem(KEY);
    return v === "light" || v === "dark" ? v : null;
  };
  const apply = () => {
    root.dataset.theme = chosen() || (system.matches ? "dark" : "light");
  };
  system.addEventListener("change", apply);
  apply();

  globalThis.YTLooperTheme = {
    current: () => root.dataset.theme,
    toggle() {
      const next = root.dataset.theme === "dark" ? "light" : "dark";
      // Choosing what the system already shows goes back to following the system.
      if (next === (system.matches ? "dark" : "light")) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, next);
      apply();
      return next;
    },
  };
})();
