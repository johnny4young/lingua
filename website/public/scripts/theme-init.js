try {
  const stored = localStorage.getItem('lingua-theme');
  if (stored === 'light' || stored === 'dark') {
    document.documentElement.setAttribute('data-theme', stored);
  }
} catch {}

if (window.matchMedia('(prefers-reduced-motion: no-preference)').matches) {
  document.documentElement.classList.add('m-enter');
  window.setTimeout(() => {
    document.documentElement.classList.add('m-enter-done');
  }, 700);
}
