(function () {
  function safeLocalStorageSet(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {}
  }

  function bindLanguageSelects() {
    document.querySelectorAll('[data-language-select]').forEach((select) => {
      if (!(select instanceof HTMLSelectElement)) return;
      if (select.dataset.bound === 'true') return;
      select.dataset.bound = 'true';
      select.addEventListener('change', () => {
        const option = select.selectedOptions[0];
        const locale = option && option.dataset.locale;
        const href = select.value;
        if (!locale || !href || !href.startsWith('/') || href.startsWith('//')) return;
        safeLocalStorageSet('lingua-locale', locale);
        window.location.assign(href);
      });
    });
  }

  function bindThemeToggle() {
    document.querySelectorAll('[data-theme-toggle], #theme-toggle').forEach((toggle) => {
      if (!(toggle instanceof HTMLElement) || toggle.dataset.themeBound === 'true') return;
      toggle.dataset.themeBound = 'true';
      toggle.addEventListener('click', () => {
        const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
        document.documentElement.setAttribute('data-theme', next);
        safeLocalStorageSet('lingua-theme', next);
      });
    });
  }

  function bindMobileNav() {
    const navBtn = document.getElementById('nav-toggle');
    const mobileNav = document.getElementById('mobile-nav');
    if (!navBtn || !mobileNav) return;

    function setOpen(open) {
      if (open) {
        mobileNav.removeAttribute('hidden');
        navBtn.setAttribute('aria-expanded', 'true');
      } else {
        mobileNav.setAttribute('hidden', '');
        navBtn.setAttribute('aria-expanded', 'false');
      }
    }

    navBtn.addEventListener('click', () => {
      setOpen(mobileNav.hasAttribute('hidden'));
    });
    mobileNav.querySelectorAll('a').forEach((link) => {
      link.addEventListener('click', () => setOpen(false));
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !mobileNav.hasAttribute('hidden')) {
        setOpen(false);
        navBtn.focus();
      }
    });
  }

  function updateOsLabels() {
    const ua = navigator.userAgent;
    document.querySelectorAll('[data-os-label]').forEach((label) => {
      if (!(label instanceof HTMLElement)) return;
      const os = label.dataset;
      let text = os.osGeneric || label.textContent || '';
      if (/Macintosh|Mac OS X|iPhone|iPad/i.test(ua)) text = os.osMacos || text;
      else if (/Windows/i.test(ua)) text = os.osWindows || text;
      else if (/Linux|X11/i.test(ua)) text = os.osLinux || text;
      label.textContent = text;
    });
  }

  function bindHeroRunner() {
    document.querySelectorAll('[data-hero-runner]').forEach((root) => {
      if (!(root instanceof HTMLElement)) return;
      const tabs = Array.from(root.querySelectorAll('.hero-tab')).filter((tab) => tab instanceof HTMLButtonElement);
      const panels = Array.from(root.querySelectorAll('.hero-panel')).filter((panel) => panel instanceof HTMLElement);

      function activate(lang) {
        tabs.forEach((tab) => {
          const active = tab.dataset.lang === lang;
          tab.classList.toggle('is-active', active);
          tab.setAttribute('aria-selected', active ? 'true' : 'false');
        });
        panels.forEach((panel) => {
          const active = panel.dataset.lang === lang;
          panel.hidden = !active;
          panel.inert = !active;
          panel.classList.toggle('is-active', active);
        });
      }

      tabs.forEach((tab) => {
        tab.addEventListener('click', () => {
          if (tab.dataset.lang) activate(tab.dataset.lang);
        });
        tab.addEventListener('keydown', (event) => {
          const index = tabs.indexOf(tab);
          if (event.key === 'ArrowRight') {
            event.preventDefault();
            tabs[(index + 1) % tabs.length].focus();
            tabs[(index + 1) % tabs.length].click();
          } else if (event.key === 'ArrowLeft') {
            event.preventDefault();
            tabs[(index - 1 + tabs.length) % tabs.length].focus();
            tabs[(index - 1 + tabs.length) % tabs.length].click();
          }
        });
      });
    });
  }

  function bindCheckoutReference() {
    const wrapper = document.querySelector('[data-checkout-reference]');
    if (!wrapper) return;
    const slot = wrapper.querySelector('[data-checkout-id]');
    if (!slot) return;
    const params = new URLSearchParams(window.location.search);
    const raw = params.get('checkout_id') || '';
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(raw)) return;
    slot.textContent = raw;
    wrapper.hidden = false;
  }

  function bindHeroEntrance() {
    const html = document.documentElement;
    const hero = document.querySelector('.hero[data-enter]');
    if (!hero) return;
    if (
      !html.classList.contains('m-enter') ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      hero.classList.add('is-entered');
      return;
    }

    const targets = Array.from(hero.querySelectorAll('.hero-copy > *, .hero-visual'));
    const ease = 'cubic-bezier(0.22, 1, 0.36, 1)';
    targets.forEach((el, index) => {
      el.animate(
        [
          { opacity: 0, transform: 'translateY(10px)' },
          { opacity: 1, transform: 'none' },
        ],
        {
          duration: 420,
          delay: Math.min(index, 6) * 55,
          easing: ease,
          fill: 'both',
        }
      );
    });
    hero.classList.add('is-entered');
  }

  function bindShowcaseTabs() {
    document.querySelectorAll('[data-showcase-tabs]').forEach((root) => {
      if (!(root instanceof HTMLElement) || root.dataset.tabsBound === 'true') return;
      const tabs = Array.from(root.querySelectorAll('[role="tab"], [data-tab-target]')).filter(
        (el) => el instanceof HTMLButtonElement
      );
      const panels = Array.from(root.querySelectorAll('[role="tabpanel"], [data-tab-panel]')).filter(
        (el) => el instanceof HTMLElement
      );
      if (tabs.length === 0 || panels.length === 0) return;
      root.dataset.tabsBound = 'true';

      function activate(nextId) {
        tabs.forEach((tab) => {
          const ctrl = tab.getAttribute('aria-controls') || tab.dataset.tabTarget || tab.id;
          const active = tab.id === nextId || ctrl === nextId;
          tab.classList.toggle('is-active', active);
          if (tab.getAttribute('role') === 'tab') {
            tab.setAttribute('aria-selected', active ? 'true' : 'false');
          } else {
            tab.setAttribute('aria-pressed', active ? 'true' : 'false');
          }
        });
        panels.forEach((panel) => {
          const active =
            panel.id === nextId ||
            panel.dataset.tabPanel === nextId ||
            panel.getAttribute('aria-labelledby') === nextId;
          panel.hidden = !active;
          panel.inert = !active;
          panel.classList.toggle('is-active', active);
        });
      }

      tabs.forEach((tab, index) => {
        tab.addEventListener('click', () => {
          const targetId = tab.getAttribute('aria-controls') || tab.dataset.tabTarget || tab.id;
          activate(targetId);
        });
        tab.addEventListener('keydown', (event) => {
          let nextIndex = -1;
          if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
            nextIndex = (index + 1) % tabs.length;
          } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
            nextIndex = (index - 1 + tabs.length) % tabs.length;
          }
          if (nextIndex < 0) return;
          event.preventDefault();
          const nextTab = tabs[nextIndex];
          nextTab.focus();
          const targetId = nextTab.getAttribute('aria-controls') || nextTab.dataset.tabTarget || nextTab.id;
          activate(targetId);
        });
      });
    });
  }

  function normalizeSearchValue(value) {
    return value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLocaleLowerCase()
      .trim();
  }

  function bindCliSearch() {
    const roots = Array.from(document.querySelectorAll('[data-cli-search]'));
    if (roots.length === 0) return;

    roots.forEach((root) => {
      if (!(root instanceof HTMLElement) || root.dataset.bound === 'true') return;
      const input = root.querySelector('input[type="search"]');
      const clear = root.querySelector('[data-cli-search-clear]');
      const results = root.querySelector('[data-cli-search-results]');
      const indexNode = document.querySelector('[data-cli-search-index]');
      if (!(input instanceof HTMLInputElement) || !(clear instanceof HTMLButtonElement) || !(results instanceof HTMLElement) || !(indexNode instanceof HTMLTextAreaElement)) return;

      let items = [];
      try {
        const parsed = JSON.parse(indexNode.value || '[]');
        if (Array.isArray(parsed)) items = parsed;
      } catch {
        return;
      }

      function render() {
        const query = normalizeSearchValue(input.value);
        clear.hidden = query.length === 0;
        results.replaceChildren();
        results.hidden = query.length === 0;
        if (query.length === 0) return;

        const terms = query.split(/\s+/).filter(Boolean);
        const matches = items
          .filter((item) => {
            const haystack = normalizeSearchValue(`${item.title} ${item.description} ${item.searchText}`);
            return terms.every((term) => haystack.includes(term));
          })
          .slice(0, 7);

        if (matches.length === 0) {
          const empty = document.createElement('p');
          empty.textContent = root.dataset.noResults || 'No results.';
          results.append(empty);
          return;
        }

        results.setAttribute('aria-label', root.dataset.resultsLabel || 'Search results');
        matches.forEach((item) => {
          const link = document.createElement('a');
          link.href = item.href;
          const title = document.createElement('strong');
          title.textContent = item.title;
          const description = document.createElement('span');
          description.textContent = item.description;
          link.append(title, description);
          results.append(link);
        });
      }

      input.addEventListener('input', render);
      input.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        input.value = '';
        render();
      });
      clear.addEventListener('click', () => {
        input.value = '';
        render();
        input.focus();
      });
      root.dataset.bound = 'true';
    });

    document.addEventListener('keydown', (event) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
      const active = document.activeElement;
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
      const visibleInput = roots
        .map((root) => root.querySelector('input[type="search"]'))
        .find((input) => input instanceof HTMLInputElement && input.offsetParent !== null);
      if (!(visibleInput instanceof HTMLInputElement)) return;
      event.preventDefault();
      visibleInput.focus();
    });
  }

  function bindCliCodeCopy() {
    document.querySelectorAll('[data-cli-docs]').forEach((root) => {
      if (!(root instanceof HTMLElement)) return;
      const idleLabel = root.dataset.copyLabel || 'Copy';
      const successLabel = root.dataset.copySuccess || 'Copied';
      const errorLabel = root.dataset.copyError || 'Copy failed';
      root.querySelectorAll('.cli-prose pre').forEach((pre) => {
        if (!(pre instanceof HTMLElement) || pre.dataset.copyBound === 'true') return;
        const code = pre.querySelector('code');
        if (!(code instanceof HTMLElement)) return;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'cli-copy-button';
        button.textContent = idleLabel;
        button.setAttribute('aria-label', idleLabel);
        button.setAttribute('aria-live', 'polite');
        let resetTimer;
        const setLabel = (label) => {
          button.textContent = label;
          button.setAttribute('aria-label', label);
        };
        button.addEventListener('click', async () => {
          try {
            if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') throw new Error('clipboard unavailable');
            await navigator.clipboard.writeText(code.textContent || '');
            setLabel(successLabel);
          } catch {
            setLabel(errorLabel);
          }
          window.clearTimeout(resetTimer);
          resetTimer = window.setTimeout(() => {
            setLabel(idleLabel);
          }, 1600);
        });
        pre.append(button);
        pre.dataset.copyBound = 'true';
      });
    });
  }

  function init() {
    bindLanguageSelects();
    bindThemeToggle();
    bindMobileNav();
    updateOsLabels();
    bindHeroEntrance();
    bindHeroRunner();
    bindShowcaseTabs();
    bindCheckoutReference();
    bindCliSearch();
    bindCliCodeCopy();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
