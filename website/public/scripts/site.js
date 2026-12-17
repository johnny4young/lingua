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

  function showcaseButtons(frame) {
    return Array.from(frame.querySelectorAll('[data-showcase-option]')).filter(
      (btn) => btn instanceof HTMLButtonElement
    );
  }

  function setShowcaseTheme(frame, buttons, themeId) {
    frame.setAttribute('data-showcase-theme', themeId);
    buttons.forEach((btn) => {
      btn.setAttribute('aria-pressed', btn.dataset.showcaseOption === themeId ? 'true' : 'false');
    });
  }

  function syncShowcaseFrames(themeId) {
    document.querySelectorAll('[data-showcase-frame]').forEach((frame) => {
      if (!(frame instanceof HTMLElement)) return;
      const buttons = showcaseButtons(frame);
      if (buttons.length === 0) return;
      setShowcaseTheme(frame, buttons, themeId);
    });
  }

  function syncThemeToggleState(toggle, theme) {
    if (!(toggle instanceof HTMLButtonElement)) return;
    toggle.setAttribute('aria-pressed', theme === 'light' ? 'true' : 'false');
  }

  function bindThemeToggle() {
    const toggle = document.getElementById('theme-toggle');
    const current = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    syncThemeToggleState(toggle, current);

    toggle && toggle.addEventListener('click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', next);
      safeLocalStorageSet('lingua-theme', next);
      syncThemeToggleState(toggle, next);
      syncShowcaseFrames(next);
    });

    window.addEventListener('storage', (event) => {
      if (event.key !== 'lingua-theme') return;
      if (event.newValue !== 'light' && event.newValue !== 'dark') return;
      document.documentElement.setAttribute('data-theme', event.newValue);
      syncThemeToggleState(toggle, event.newValue);
      syncShowcaseFrames(event.newValue);
    });
  }

  function bindShowcaseThemeSwitcher() {
    const frames = Array.from(document.querySelectorAll('[data-showcase-frame]')).filter(
      (frame) => frame instanceof HTMLElement
    );
    if (frames.length === 0) return;

    const initialTheme = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';

    frames.forEach((frame) => {
      const buttons = showcaseButtons(frame);
      if (buttons.length === 0) return;

      setShowcaseTheme(frame, buttons, initialTheme);

      buttons.forEach((btn) => {
        btn.addEventListener('click', () => {
          const target = btn.dataset.showcaseOption;
          if (!target) return;
          setShowcaseTheme(frame, buttons, target);
        });
      });
    });
  }

  function bindMobileNav() {
    const navBtn = document.getElementById('nav-toggle');
    const mobileNav = document.getElementById('mobile-nav');
    navBtn && navBtn.addEventListener('click', () => {
      const open = mobileNav && mobileNav.hasAttribute('hidden');
      if (open) {
        mobileNav.removeAttribute('hidden');
        navBtn.setAttribute('aria-expanded', 'true');
      } else if (mobileNav) {
        mobileNav.setAttribute('hidden', '');
        navBtn.setAttribute('aria-expanded', 'false');
      }
    });
  }

  function detectPlatformId() {
    const ua = navigator.userAgent;
    if (/Macintosh|Mac OS X|iPhone|iPad/i.test(ua)) return 'macos';
    if (/Windows/i.test(ua)) return 'windows';
    if (/Linux|X11/i.test(ua)) return 'linux';
    return null;
  }

  function updateOsLabels() {
    const detected = detectPlatformId();
    document.querySelectorAll('[data-os-label]').forEach((label) => {
      if (!(label instanceof HTMLElement)) return;
      const os = label.dataset;
      let text = os.osGeneric || label.textContent || '';
      if (detected === 'macos') text = os.osMacos || text;
      else if (detected === 'windows') text = os.osWindows || text;
      else if (detected === 'linux') text = os.osLinux || text;
      label.textContent = text;
    });

    if (!detected) return;
    document.querySelectorAll('[data-download-platform]').forEach((card) => {
      if (!(card instanceof HTMLElement)) return;
      const matches = card.dataset.downloadPlatform === detected;
      card.classList.toggle('is-detected', matches);
      const badge = card.querySelector('[data-platform-detected-badge]');
      if (badge instanceof HTMLElement) {
        badge.hidden = !matches;
      }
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
          if (active) {
            panel.hidden = false;
            requestAnimationFrame(() => panel.classList.add('is-active'));
          } else {
            panel.classList.remove('is-active');
            window.setTimeout(() => {
              if (!panel.classList.contains('is-active')) panel.hidden = true;
            }, 220);
          }
        });
      }

      tabs.forEach((tab) => {
        tab.addEventListener('pointerenter', () => {
          if (tab.dataset.lang) activate(tab.dataset.lang);
        });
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

  function bindKineticHero() {
    const hero = document.querySelector('[data-kinetic-hero]');
    if (!(hero instanceof HTMLElement)) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    let frame = 0;
    hero.addEventListener('pointermove', (event) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const bounds = hero.getBoundingClientRect();
        const x = ((event.clientX - bounds.left) / bounds.width) * 100;
        const y = ((event.clientY - bounds.top) / bounds.height) * 100;
        hero.style.setProperty('--pointer-x', `${Math.max(0, Math.min(100, x)).toFixed(2)}%`);
        hero.style.setProperty('--pointer-y', `${Math.max(0, Math.min(100, y)).toFixed(2)}%`);
      });
    });
    hero.addEventListener('pointerleave', () => {
      hero.style.removeProperty('--pointer-x');
      hero.style.removeProperty('--pointer-y');
    });
  }

  function bindHistoryLeadTips() {
    // Release-history feature chips: a chip in the right half of its
    // list anchors its hover tooltip to the right so long changelog
    // descriptions never overflow the viewport. Chips have no layout
    // while the <details> is closed, so placement runs on open (and
    // again on resize for the open rows).
    const detailsNodes = Array.from(document.querySelectorAll('.history-item details'));
    if (detailsNodes.length === 0) return;

    function placeTips(list) {
      const mid = list.clientWidth / 2;
      list.querySelectorAll('li').forEach((chip) => {
        chip.classList.toggle('tip-right', chip.offsetLeft + chip.offsetWidth / 2 > mid);
      });
    }

    detailsNodes.forEach((node) => {
      node.addEventListener('toggle', () => {
        if (!node.open) return;
        const list = node.querySelector('.history-leads');
        if (list) placeTips(list);
      });
    });

    let resizeFrame = 0;
    window.addEventListener('resize', () => {
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(() => {
        detailsNodes.forEach((node) => {
          if (!node.open) return;
          const list = node.querySelector('.history-leads');
          if (list) placeTips(list);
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

  function normalizeSearchValue(value) {
    return value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLocaleLowerCase()
      .trim();
  }

  function bindIndexedSearch(rootSelector, indexSelector, clearSelector, resultsSelector) {
    const roots = Array.from(document.querySelectorAll(rootSelector));
    if (roots.length === 0) return [];

    roots.forEach((root) => {
      if (!(root instanceof HTMLElement) || root.dataset.bound === 'true') return;
      const input = root.querySelector('input[type="search"]');
      const clear = root.querySelector(clearSelector);
      const results = root.querySelector(resultsSelector);
      const indexNode = document.querySelector(indexSelector);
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

    return roots;
  }

  function bindSiteSearches() {
    const cliRoots = bindIndexedSearch('[data-cli-search]', '[data-cli-search-index]', '[data-cli-search-clear]', '[data-cli-search-results]');
    const docRoots = bindIndexedSearch('[data-doc-search]', '[data-doc-search-index]', '[data-doc-search-clear]', '[data-doc-search-results]');
    const allRoots = [...cliRoots, ...docRoots];
    const changelogInput = document.querySelector('[data-changelog-search]');
    if (allRoots.length === 0 && !(changelogInput instanceof HTMLInputElement)) return;

    document.addEventListener('keydown', (event) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
      const active = document.activeElement;
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement) return;
      const visibleInput =
        allRoots
          .map((root) => root.querySelector('input[type="search"]'))
          .find((input) => input instanceof HTMLInputElement && input.offsetParent !== null) ||
        (changelogInput instanceof HTMLInputElement && changelogInput.offsetParent !== null ? changelogInput : null);
      if (!(visibleInput instanceof HTMLInputElement)) return;
      event.preventDefault();
      visibleInput.focus();
    });
  }

  function attachCopyButton(pre, idleLabel, successLabel, errorLabel, className) {
    if (!(pre instanceof HTMLElement) || pre.dataset.copyBound === 'true') return;
    const code = pre.querySelector('code');
    if (!(code instanceof HTMLElement)) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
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
        await navigator.clipboard.writeText((code.textContent || '').trim());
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
  }

  function bindCodeCopy() {
    document.querySelectorAll('[data-cli-docs]').forEach((root) => {
      if (!(root instanceof HTMLElement)) return;
      const idleLabel = root.dataset.copyLabel || 'Copy';
      const successLabel = root.dataset.copySuccess || 'Copied';
      const errorLabel = root.dataset.copyError || 'Copy failed';
      root.querySelectorAll('.cli-prose pre').forEach((pre) => {
        attachCopyButton(pre, idleLabel, successLabel, errorLabel, 'cli-copy-button');
      });
    });

    document.querySelectorAll('[data-docs-page]').forEach((root) => {
      if (!(root instanceof HTMLElement)) return;
      const idleLabel = root.dataset.copyLabel || 'Copy';
      const successLabel = root.dataset.copySuccess || 'Copied';
      const errorLabel = root.dataset.copyError || 'Copy failed';
      root.querySelectorAll('.doc-prose pre').forEach((pre) => {
        attachCopyButton(pre, idleLabel, successLabel, errorLabel, 'code-copy-button');
      });
    });

    document.querySelectorAll('[data-copy-code]').forEach((container) => {
      if (!(container instanceof HTMLElement)) return;
      const idleLabel = container.dataset.copyLabel || 'Copy';
      const successLabel = container.dataset.copySuccess || 'Copied';
      const errorLabel = container.dataset.copyError || 'Copy failed';
      container.querySelectorAll('.verify-cmd-box').forEach((box) => {
        if (!(box instanceof HTMLElement) || box.dataset.copyBound === 'true') return;
        const code = box.querySelector('pre code');
        if (!(code instanceof HTMLElement)) return;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'code-copy-button';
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
            await navigator.clipboard.writeText((code.textContent || '').trim());
            setLabel(successLabel);
          } catch {
            setLabel(errorLabel);
          }
          window.clearTimeout(resetTimer);
          resetTimer = window.setTimeout(() => {
            setLabel(idleLabel);
          }, 1600);
        });
        box.append(button);
        box.dataset.copyBound = 'true';
      });
    });
  }

  function bindScrollableTables() {
    document.querySelectorAll('.prose table').forEach((table) => {
      if (!(table instanceof HTMLElement)) return;
      if (table.scrollWidth > table.clientWidth + 2 && !table.hasAttribute('tabindex')) {
        table.setAttribute('tabindex', '0');
      }
    });
  }

  function bindChangelogControls() {
    const root = document.querySelector('[data-changelog-root]');
    if (!(root instanceof HTMLElement) || root.dataset.bound === 'true') return;
    root.dataset.bound = 'true';

    const searchInput = root.querySelector('[data-changelog-search]');
    const clearBtn = root.querySelector('[data-changelog-clear]');
    const filterButtons = Array.from(root.querySelectorAll('[data-changelog-filter]')).filter((el) => el instanceof HTMLButtonElement);
    const toggleAllBtn = root.querySelector('[data-changelog-toggle-all]');
    const statusEl = root.querySelector('[data-changelog-status]');
    const emptyEl = root.querySelector('[data-changelog-empty]');
    const resetBtn = root.querySelector('[data-changelog-reset]');
    const releases = Array.from(root.querySelectorAll('[data-changelog-release]')).filter((el) => el instanceof HTMLElement);
    const disclosures = releases
      .map((rel) => rel.querySelector(':scope > .release-body > details.release-disclosure'))
      .filter((el) => el instanceof HTMLDetailsElement);
    const indexLinks = Array.from(root.querySelectorAll('[data-changelog-index-link]')).filter((el) => el instanceof HTMLAnchorElement);

    const totalReleases = releases.length;
    const allLabel = root.dataset.statusAll || `${totalReleases} releases`;
    const filteredTpl = root.dataset.statusFiltered || '{releases} releases · {items} changes';
    let activeCategory = 'all';

    // Pre-cache normalized text once so filtering stays well under 50ms for INP.
    const releaseCache = releases.map((releaseEl) => {
      const version = normalizeSearchValue(releaseEl.dataset.version || '');
      const date = normalizeSearchValue(releaseEl.dataset.date || '');
      const disclosure = releaseEl.querySelector(':scope > .release-body > details.release-disclosure');
      const sections = Array.from(releaseEl.querySelectorAll('[data-changelog-section]')).map((secEl) => {
        const category = secEl.getAttribute('data-category') || 'other';
        const overflow = secEl.querySelector('details.section-overflow');
        const items = Array.from(secEl.querySelectorAll('li[data-changelog-item]')).map((li) => ({
          el: li,
          text: normalizeSearchValue(li.textContent || ''),
        }));
        return { el: secEl, category, overflow, items };
      });
      return {
        el: releaseEl,
        id: releaseEl.id,
        version,
        date,
        disclosure: disclosure instanceof HTMLDetailsElement ? disclosure : null,
        defaultOpen: disclosure instanceof HTMLDetailsElement ? disclosure.hasAttribute('open') : true,
        sections,
      };
    });

    function syncToggleAllState() {
      if (!(toggleAllBtn instanceof HTMLButtonElement) || disclosures.length === 0) return;
      const visibleDisclosures = disclosures.filter((d) => !d.closest('[data-changelog-release]')?.hidden);
      const allOpen = visibleDisclosures.length > 0 && visibleDisclosures.every((d) => d.open);
      toggleAllBtn.setAttribute('aria-expanded', allOpen ? 'true' : 'false');
    }

    function applyFilters() {
      const query = searchInput instanceof HTMLInputElement ? normalizeSearchValue(searchInput.value) : '';
      const terms = query ? query.split(/\s+/).filter(Boolean) : [];
      const isFiltering = terms.length > 0 || activeCategory !== 'all';

      if (clearBtn instanceof HTMLButtonElement) clearBtn.hidden = query.length === 0;

      let matchedReleases = 0;
      let matchedItems = 0;
      const visibleIds = new Set();

      releaseCache.forEach((rel) => {
        const releaseHeaderMatches = terms.length > 0 && terms.every((term) => rel.version.includes(term) || rel.date.includes(term));
        let releaseVisibleItems = 0;

        rel.sections.forEach((sec) => {
          const categoryMatches = activeCategory === 'all' || sec.category === activeCategory;
          let sectionVisibleItems = 0;
          let overflowHasMatch = false;

          sec.items.forEach((item) => {
            const matches =
              categoryMatches &&
              (terms.length === 0 || releaseHeaderMatches || terms.every((term) => item.text.includes(term)));
            item.el.hidden = !matches;
            if (matches) {
              sectionVisibleItems += 1;
              if (sec.overflow && sec.overflow.contains(item.el)) overflowHasMatch = true;
            }
          });

          sec.el.hidden = sectionVisibleItems === 0;
          if (sec.overflow instanceof HTMLDetailsElement) {
            if (isFiltering && overflowHasMatch) {
              sec.overflow.open = true;
            } else if (!isFiltering) {
              sec.overflow.open = false;
            }
            const overflowVisible = Array.from(sec.overflow.querySelectorAll('li[data-changelog-item]')).some((li) => !li.hidden);
            sec.overflow.hidden = !overflowVisible;
          }
          releaseVisibleItems += sectionVisibleItems;
        });

        const showRelease = releaseVisibleItems > 0;
        rel.el.hidden = !showRelease;
        if (showRelease) {
          matchedReleases += 1;
          matchedItems += releaseVisibleItems;
          visibleIds.add(rel.id);
          if (rel.disclosure) {
            rel.disclosure.open = isFiltering ? true : rel.defaultOpen;
          }
        }
      });

      indexLinks.forEach((link) => {
        const targetId = (link.getAttribute('href') || '').replace(/^#/, '');
        const li = link.closest('li');
        if (li) li.hidden = !visibleIds.has(targetId);
      });

      if (statusEl instanceof HTMLElement) {
        statusEl.textContent = isFiltering
          ? filteredTpl.replace('{releases}', String(matchedReleases)).replace('{items}', String(matchedItems))
          : allLabel;
      }
      if (emptyEl instanceof HTMLElement) {
        emptyEl.hidden = matchedReleases > 0;
      }
      syncToggleAllState();
    }

    function openTargetHash() {
      const hash = window.location.hash.replace(/^#/, '');
      if (!hash) return;
      const target = document.getElementById(hash);
      if (!(target instanceof HTMLElement)) return;
      const disclosure = target.querySelector('details.release-disclosure');
      if (disclosure instanceof HTMLDetailsElement && !disclosure.open) {
        disclosure.open = true;
        syncToggleAllState();
      }
    }

    if (searchInput instanceof HTMLInputElement) {
      let frame = 0;
      searchInput.addEventListener('input', () => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(applyFilters);
      });
      searchInput.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        searchInput.value = '';
        applyFilters();
      });
    }

    if (clearBtn instanceof HTMLButtonElement && searchInput instanceof HTMLInputElement) {
      clearBtn.addEventListener('click', () => {
        searchInput.value = '';
        applyFilters();
        searchInput.focus();
      });
    }

    filterButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        activeCategory = btn.dataset.changelogFilter || 'all';
        filterButtons.forEach((other) => {
          other.setAttribute('aria-pressed', other === btn ? 'true' : 'false');
        });
        applyFilters();
      });
    });

    if (toggleAllBtn instanceof HTMLButtonElement) {
      toggleAllBtn.addEventListener('click', () => {
        const expand = toggleAllBtn.getAttribute('aria-expanded') !== 'true';
        disclosures.forEach((d) => {
          if (!d.closest('[data-changelog-release]')?.hidden) {
            d.open = expand;
          }
        });
        syncToggleAllState();
      });
    }

    root.addEventListener(
      'toggle',
      (event) => {
        if (event.target instanceof HTMLDetailsElement && event.target.classList.contains('release-disclosure')) {
          syncToggleAllState();
        }
      },
      true
    );

    if (resetBtn instanceof HTMLButtonElement) {
      resetBtn.addEventListener('click', () => {
        if (searchInput instanceof HTMLInputElement) searchInput.value = '';
        activeCategory = 'all';
        filterButtons.forEach((btn) => {
          btn.setAttribute('aria-pressed', btn.dataset.changelogFilter === 'all' ? 'true' : 'false');
        });
        applyFilters();
        if (searchInput instanceof HTMLInputElement) searchInput.focus();
      });
    }

    indexLinks.forEach((link) => {
      link.addEventListener('click', () => {
        const targetId = (link.getAttribute('href') || '').replace(/^#/, '');
        const target = targetId ? document.getElementById(targetId) : null;
        const disclosure = target && target.querySelector('details.release-disclosure');
        if (disclosure instanceof HTMLDetailsElement) {
          disclosure.open = true;
          syncToggleAllState();
        }
      });
    });

    window.addEventListener('hashchange', openTargetHash);
    openTargetHash();
    syncToggleAllState();
  }

  function init() {
    bindLanguageSelects();
    bindThemeToggle();
    bindShowcaseThemeSwitcher();
    bindMobileNav();
    updateOsLabels();
    bindHeroRunner();
    bindKineticHero();
    bindHistoryLeadTips();
    bindCheckoutReference();
    bindSiteSearches();
    bindCodeCopy();
    bindScrollableTables();
    bindChangelogControls();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
