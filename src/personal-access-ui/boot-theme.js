/* Frame-0 theme stamp: executes synchronously in <head> before stylesheets paint to prevent white/dark flash. */
(() => {
  try {
    const raw = localStorage.getItem('weftmate.desktop.appearance.v1');
    const pref = raw ? JSON.parse(raw)?.theme : 'system';
    const dark = pref === 'dark' || (pref !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
    const root = document.documentElement;
    root.dataset.theme = dark ? 'dark' : 'light';
    root.style.colorScheme = dark ? 'dark' : 'light';
    root.style.background = dark ? '#040711' : '#f2f6fc';
  } catch { /* ignore storage errors */ }
})();
