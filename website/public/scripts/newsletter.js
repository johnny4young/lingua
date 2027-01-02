(function () {
  const TURNSTILE_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
  let turnstileLoader = null;

  function loadTurnstileScript() {
    if (window.turnstile && typeof window.turnstile.render === 'function') {
      return Promise.resolve(window.turnstile);
    }
    if (turnstileLoader) return turnstileLoader;

    turnstileLoader = new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${TURNSTILE_SRC}"]`);
      if (existing) {
        if (existing.dataset.turnstileState === 'error') {
          existing.remove();
        } else {
          existing.addEventListener(
            'load',
            () => {
              if (window.turnstile && typeof window.turnstile.render === 'function') {
                resolve(window.turnstile);
              } else {
                existing.dataset.turnstileState = 'error';
                existing.remove();
                turnstileLoader = null;
                reject(new Error('Turnstile API unavailable'));
              }
            },
            { once: true }
          );
          existing.addEventListener(
            'error',
            () => {
              existing.dataset.turnstileState = 'error';
              existing.remove();
              turnstileLoader = null;
              reject(new Error('Turnstile script failed to load'));
            },
            { once: true }
          );
          return;
        }
      }

      const script = document.createElement('script');
      script.src = TURNSTILE_SRC;
      script.async = true;
      script.defer = true;
      script.addEventListener(
        'load',
        () => {
          if (window.turnstile && typeof window.turnstile.render === 'function') {
            script.dataset.turnstileState = 'loaded';
            resolve(window.turnstile);
          } else {
            script.dataset.turnstileState = 'error';
            script.remove();
            turnstileLoader = null;
            reject(new Error('Turnstile API unavailable'));
          }
        },
        { once: true }
      );
      script.addEventListener(
        'error',
        () => {
          script.dataset.turnstileState = 'error';
          script.remove();
          turnstileLoader = null;
          reject(new Error('Turnstile script failed to load'));
        },
        { once: true }
      );
      document.head.append(script);
    });

    return turnstileLoader;
  }

  function renderStatus(el, state, prefix, linkLabel, suffix, reason = '') {
    if (!(el instanceof HTMLElement)) return;
    el.dataset.state = state;
    el.dataset.reason = reason;
    el.replaceChildren();
    if (!prefix && !linkLabel && !suffix) return;

    if (prefix) el.append(document.createTextNode(prefix));
    if (linkLabel) {
      const link = document.createElement('a');
      link.href = '/rss.xml';
      link.textContent = linkLabel;
      el.append(link);
    }
    if (suffix) el.append(document.createTextNode(suffix));
  }

  function bindNewsletterForm(form) {
    if (!(form instanceof HTMLFormElement) || form.dataset.bound === 'true') return;
    form.dataset.bound = 'true';

    const emailInput = form.querySelector('input[name="email"]');
    const crossPromoInput = form.querySelector('input[name="crossPromo"]');
    const submitBtn = form.querySelector('button[type="submit"]');
    const statusEl = form.querySelector('[data-newsletter-status]');
    const widgetSlot = form.querySelector('[data-newsletter-turnstile]');

    if (!(emailInput instanceof HTMLInputElement) || !(submitBtn instanceof HTMLButtonElement)) {
      return;
    }

    const endpoint = form.dataset.endpoint || 'https://updates.johnny4young.dev/api/subscribe';
    const product = form.dataset.product || 'lingua';
    const lang = form.dataset.lang || 'en';
    const source = form.dataset.source || 'site';
    const siteKey = (form.dataset.turnstileSiteKey || '').trim();
    const idleLabel = submitBtn.textContent || 'Subscribe';
    const submittingLabel = form.dataset.submitting || idleLabel;
    const rssLabel = form.dataset.rssLink || 'RSS';

    let widgetId = null;
    let turnstileToken = '';
    let turnstileMounting = false;
    let turnstileFailed = false;
    let submitting = false;

    function showTurnstileError() {
      renderStatus(
        statusEl,
        'error',
        form.dataset.turnstileErrorPrefix || 'Verification failed to load. Follow releases via ',
        rssLabel,
        form.dataset.turnstileErrorSuffix || '.',
        'turnstile'
      );
    }

    function currentTheme() {
      return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    }

    function ensureTurnstile() {
      if (!siteKey || widgetId !== null || turnstileMounting) return;
      if (!(widgetSlot instanceof HTMLElement)) return;
      turnstileMounting = true;

      loadTurnstileScript()
        .then((turnstile) => {
          widgetSlot.hidden = false;
          const renderedId = turnstile.render(widgetSlot, {
            sitekey: siteKey,
            theme: currentTheme(),
            language: lang,
            callback(token) {
              turnstileToken = token || '';
              if (
                turnstileFailed ||
                (statusEl instanceof HTMLElement &&
                  (statusEl.dataset.state === 'info' || statusEl.dataset.reason === 'turnstile'))
              ) {
                turnstileFailed = false;
                renderStatus(statusEl, 'idle', '', '', '');
              }
            },
            'expired-callback'() {
              turnstileToken = '';
            },
            'error-callback'() {
              turnstileToken = '';
              turnstileFailed = true;
              showTurnstileError();
            },
          });
          if (renderedId === undefined || renderedId === null) {
            throw new Error('Turnstile widget failed to mount');
          }
          widgetId = renderedId;
          turnstileFailed = false;
          turnstileMounting = false;
        })
        .catch(() => {
          turnstileMounting = false;
          turnstileFailed = true;
          if (widgetId === null) widgetSlot.hidden = true;
          showTurnstileError();
        });
    }

    function resetTurnstile() {
      turnstileToken = '';
      if (widgetId !== null && window.turnstile && typeof window.turnstile.reset === 'function') {
        try {
          window.turnstile.reset(widgetId);
        } catch {}
      }
    }

    if (siteKey) {
      const onFirstInteract = (event) => {
        const target = event && event.target;
        const targetEl =
          target && typeof target.closest === 'function'
            ? target
            : target && target.parentElement;
        if (
          targetEl &&
          typeof targetEl.closest === 'function' &&
          targetEl.closest('a[href], [data-newsletter-privacy]')
        ) {
          return;
        }
        form.removeEventListener('focusin', onFirstInteract);
        form.removeEventListener('pointerdown', onFirstInteract);
        ensureTurnstile();
      };
      form.addEventListener('focusin', onFirstInteract);
      form.addEventListener('pointerdown', onFirstInteract);
    }

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (submitting) return;

      const email = emailInput.value.trim();
      if (!email || !emailInput.checkValidity() || !EMAIL_RE.test(email)) {
        renderStatus(statusEl, 'error', form.dataset.invalidEmail || 'Enter a valid email address.', '', '');
        emailInput.focus();
        return;
      }

      if (!siteKey) {
        renderStatus(
          statusEl,
          'info',
          form.dataset.disabledPrefix || 'Email signups are not active on this build. Follow releases via ',
          rssLabel,
          form.dataset.disabledSuffix || '.'
        );
        return;
      }

      if (!turnstileToken) {
        if (turnstileFailed) {
          if (widgetId !== null) resetTurnstile();
          else ensureTurnstile();
          showTurnstileError();
          return;
        }
        ensureTurnstile();
        renderStatus(
          statusEl,
          'info',
          form.dataset.missingVerification || 'Complete the verification check first.',
          '',
          ''
        );
        return;
      }

      submitting = true;
      submitBtn.disabled = true;
      submitBtn.textContent = submittingLabel;
      renderStatus(statusEl, 'idle', '', '', '');

      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            email,
            product,
            lang,
            crossPromo: crossPromoInput instanceof HTMLInputElement ? crossPromoInput.checked : false,
            source,
            turnstileToken,
          }),
        });

        if (response.ok) {
          renderStatus(
            statusEl,
            'success',
            form.dataset.success || 'Check your inbox to confirm your subscription.',
            '',
            ''
          );
          emailInput.value = '';
          if (crossPromoInput instanceof HTMLInputElement) crossPromoInput.checked = false;
          resetTurnstile();
        } else {
          renderStatus(
            statusEl,
            'error',
            form.dataset.errorPrefix || 'Could not subscribe right now. Try again or follow via ',
            rssLabel,
            form.dataset.errorSuffix || '.'
          );
          resetTurnstile();
        }
      } catch {
        renderStatus(
          statusEl,
          'error',
          form.dataset.errorPrefix || 'Could not subscribe right now. Try again or follow via ',
          rssLabel,
          form.dataset.errorSuffix || '.'
        );
        resetTurnstile();
      } finally {
        submitting = false;
        submitBtn.disabled = false;
        submitBtn.textContent = idleLabel;
      }
    });
  }

  function init() {
    document.querySelectorAll('[data-newsletter-form]').forEach(bindNewsletterForm);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
