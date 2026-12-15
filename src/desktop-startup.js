const scheme = matchMedia('(prefers-color-scheme: dark)');
const update = () => {
  let theme = scheme.matches ? 'dark' : 'light';
  try {
    const raw = localStorage.getItem('weftmate.desktop.appearance.v1');
    const saved = raw ? JSON.parse(raw) : null;
    if (saved?.theme === 'dark' || saved?.theme === 'light') theme = saved.theme;
  } catch { /* fallback to system theme */ }
  document.documentElement.dataset.theme = theme;
};
update();
scheme.addEventListener('change', update);
