import { proOffer, type ProOffer } from '../data/proPricing.ts';
import { teamPlan, type TeamPlan } from '../data/teamPricing.ts';
import type { ShowcaseThemeId } from '../lib/showcaseThemes.ts';

/** Pro copy that changes when the Early Adopter offer ends. */
export function proOfferCopy(offer: ProOffer) {
  const { active, price, regularPrice } = offer;
  const date = offer.endsOn.en;
  return {
    teaser: {
      price: `${price} once`,
      tag: active ? 'Early Adopter' : 'Pay once',
      desc: active
        ? `Perpetual license + 12 months of updates included. Early Adopter price through ${date} (regularly ${regularPrice}).`
        : 'Perpetual license + 12 months of updates included.',
      ...(active ? { originalPrice: regularPrice } : {}),
    },
    table: {
      price,
      ...(active
        ? {
            originalPrice: regularPrice,
            promoTag: 'Early Adopter',
            promoNote: `Valid through ${date}`,
          }
        : {}),
    },
    seoPro: active
      ? `Pro at ${price} Early Adopter (regularly ${regularPrice} one-time, through ${date})`
      : `Pro at ${price} one-time`,
    ledePro: active
      ? `Pro is ${price} one-time for Early Adopters through ${date} (regularly ${regularPrice}) for a perpetual license and 12 months of updates;`
      : `Pro is ${price} once for a perpetual license and 12 months of updates;`,
    pressPro: active
      ? `Pro at ${price} Early Adopter through ${date} (regularly ${regularPrice} one-time)`
      : `Pro at ${price} one-time`,
    licensingFee: active
      ? `${price} Early Adopter price through ${date}; regularly ${regularPrice}`
      : price,
  };
}

/** Team copy that scales with POLAR_TEAM_DEVICE_LIMIT. */
export function teamPlanCopy(plan: TeamPlan) {
  return {
    teaserDesc: `Subscription (not perpetual) with one shared team key (${plan.devicesPerSeat} devices per seat) and invoicing.`,
    tableFeatures: [
      'Everything in Monthly',
      `One shared team key (${plan.devicesPerSeat} devices per seat)`,
      'Active while subscribed — cancel anytime (not perpetual)',
      'Invoicing',
    ],
  };
}

const proCopy = proOfferCopy(proOffer());
const teamCopy = teamPlanCopy(teamPlan());

export const en = {
  common: {
    languageSelect: 'Language',
    themeToggle: 'Toggle theme',
    skipToContent: 'Skip to content',
    homeAria: 'Lingua home',
    primaryNav: 'Primary navigation',
    mobilePrimaryNav: 'Mobile navigation',
    openMenu: 'Open menu',
    github: 'GitHub',
    sourceOnGitHub: 'Source on GitHub',
    download: 'Download',
    downloadLingua: 'Download Lingua',
    downloadForDesktop: 'Download for desktop',
    viewOnGitHub: 'View on GitHub',
    tryInBrowser: 'Try in browser',
    tryInBrowserNote: 'No install — runs in your browser',
    browseDocs: 'Browse the docs',
    seePricing: 'See pricing',
    seeFullComparison: 'See full comparison',
    comingSoon: 'Coming',
    external: 'external',
  },
  nav: {
    features: 'Features',
    cli: 'CLI',
    pricing: 'Pricing',
    docs: 'Docs',
    releases: 'Releases',
    changelog: 'Changelog',
  },
  footer: {
    product: 'Product',
    resources: 'Resources',
    company: 'Company',
    tagline: 'Multi-language code runner for your desktop.',
    meta: 'Source-available. Telemetry off by default. Built by a solo developer.',
    copyright: 'Lingua. Source-available under FSL-1.1-MIT.',
    rssLabel: 'RSS',
    rssAria: 'Lingua releases RSS feed',
    newsletter: {
      heading: 'Release updates',
      emailLabel: 'Email address',
      emailPlaceholder: 'you@example.com',
      crossPromo: 'Also notify me when new apps launch',
      submit: 'Subscribe',
      submitting: 'Subscribing…',
      invalidEmail: 'Enter a valid email address.',
      missingVerification: 'Complete the verification check first.',
      success: 'Check your inbox to confirm your subscription.',
      errorPrefix: 'Could not subscribe right now. Try again or follow via ',
      errorSuffix: '.',
      turnstileErrorPrefix: 'Verification failed to load. Follow releases via ',
      turnstileErrorSuffix: '.',
      disabledPrefix: 'Email signups are not enabled on this build. Follow releases via ',
      disabledSuffix: '.',
      rssLink: 'RSS',
    },
    links: {
      home: 'Home',
      features: 'Features',
      compare: 'Compare',
      pricing: 'Pricing',
      releases: 'Releases',
      changelog: 'Changelog',
      gettingStarted: 'Getting started',
      cli: 'CLI documentation',
      source: 'Source on GitHub',
      runInBrowser: 'Run in browser',
      privacy: 'Privacy',
      security: 'Security',
      licensing: 'Licensing',
      terms: 'Terms',
      press: 'Press',
    },
  },
  home: {
    title: 'Lingua — multi-language code runner for your desktop',
    hero: {
      eyebrow: 'From scratchpad to reproducible evidence',
      headline: ['Run a snippet.', 'Find the error.', 'Share'],
      headlineSuffix: 'the',
      headlineEnd: 'evidence.',
      lede: 'Try an idea without creating a project. Inspect its output and errors, then hand off a reviewed run as a file you can validate before replaying. The browser and desktop have different runtime boundaries.',
      demoLink: 'Follow the reproducible demo',
      availabilityLabel: 'What works in each edition',
      browserAvailability: 'Browser · Free JS, TS, Python and Ruby; no host Go or Rust.',
      desktopAvailability: 'Desktop · Go and Rust need local toolchains and a paid license.',
      capsuleAvailability: 'Run Capsules · export the latest run in Free; paid history browsing is separate.',
      proofLabel: 'Lingua product facts',
      proof: [
        { value: '6', label: 'runnable languages' },
        { value: '31', label: 'developer utilities' },
        { value: '0', label: 'telemetry before consent' },
      ],
      bullets: [
        'Node runtime on desktop — require() your project node_modules.',
        'Local-first AI — explain errors, apply fixes, opt-in and BYO-key.',
        'Pyodide vendored — Python runs offline.',
        'Telemetry off by default.',
      ],
      os: {
        generic: 'Download Lingua',
        macos: 'Download for macOS',
        windows: 'Download for Windows',
        linux: 'Download for Linux',
      },
    },
    heroCode: {
      context: 'local scratch',
      runtimeStatus: 'LOCAL RUNTIME',
      themeSwitcherLabel: 'Showcase appearance and theme',
      themes: {
        dark: 'Dark',
        light: 'Light',
        'nord-night': 'Nord Night',
        dracula: 'Dracula',
        'solarized-light': 'Solarized',
      } satisfies Record<ShowcaseThemeId, string>,
      footer: [
        { code: '01', title: 'Monaco', detail: 'Syntax + inline errors' },
        { code: '02', title: 'Offline', detail: 'Vendored Pyodide + WASM' },
        { code: '03', title: 'Private', detail: 'No account required' },
      ],
    },
    why: {
      eyebrow: 'Why Lingua',
      title: 'Everything here you can verify before you trust the install.',
      cards: [
        {
          icon: 'package',
          title: 'Six languages, one binary',
          body: 'JavaScript, TypeScript, Python, Ruby, Go, and Rust live inside the same Monaco-powered window. No project scaffold to test an idea.',
        },
        {
          icon: 'wifi-off',
          title: 'Python that runs without the internet',
          body: 'Pyodide v0.29.5 ships inside the desktop binary. Open Lingua on a plane, write Python, hit run. The web build does the same after the first load.',
        },
        {
          icon: 'terminal',
          title: 'Real Node, not a sandbox toy',
          body: 'Switch a JS or TS tab to the desktop Node runtime and you get the real thing: fs, path, http, and require() of every package already in your project node_modules. Lingua spawns Node directly — never through a shell — with an allow-listed environment.',
        },
        {
          icon: 'shield-check',
          title: 'Telemetry off by default',
          body: 'Anonymous telemetry stays off until you opt in and excludes source code and project paths. Explicit HTTP requests and remote AI use the endpoints you choose; review their payloads before sending.',
        },
        {
          icon: 'git-compare',
          title: 'Execution history with diffs',
          body: 'Past runs stay close to the editor, so a quick scratchpad can still show what changed between attempts.',
        },
      ],
    },
    compare: {
      eyebrow: 'Honest comparison',
      capability: 'Capability',
      chooseLingua: 'Choose Lingua when',
      chooseOther: 'Choose {competitor} when',
      cta: 'Try Lingua in your browser',
      ctaNote: 'No install, no account.',
      backToAll: 'All comparisons',
      indexTitle: 'How Lingua compares',
      indexLede:
        'Honest, verifiable side-by-sides with the tools developers actually weigh Lingua against. Each one says plainly when the other tool is the better pick.',
      indexCardCta: 'Read the comparison',
      vsLabel: 'Lingua vs',
    },
    trust: {
      aria: 'What you can verify about Lingua',
      notarized: 'Notarized by Apple',
      sourceAvailable: 'Source-available',
      noTelemetry: '0 telemetry by default',
      checksums: 'SHA-256 checksums published',
      velocity: '{count} releases since {since}',
    },
    whatsNew: {
      eyebrow: 'Shipped in Lingua',
      title: 'Six workflows that define Lingua today.',
      releaseTitle: 'Six workflows that define Lingua 1.0.',
      lede: 'Captured from real builds, not mockups. Each workflow states where it runs and when it needs Pro; the complete technical record lives in the changelog.',
      cta: 'Read the full changelog',
      latest: {
        label: 'New in',
        cta: 'Download or read the release notes',
      },
      history: {
        title: 'Every release before this one',
        lede: 'A steady record of local-first progress. Expand any version for its highlights.',
        featuresLabel: 'features',
        featureLabel: 'feature',
        olderSummary: '{count} earlier releases',
        olderSummarySingle: '{count} earlier release',
      },
      items: [
        {
          id: 'debugger',
          availability: 'Free · web + desktop',
          alt: 'Lingua JavaScript debugger paused at a conditional breakpoint with a logpoint, watch expression, variables, and stepping controls',
          title: 'Pause code without leaving the editor',
          body: 'Set pause points, conditions, and logpoints in the Monaco gutter, then step through JavaScript or TypeScript with watches, locals, and call stacks in one bounded debugging surface.',
        },
        {
          id: 'notebook',
          availability: 'Pro · web + desktop',
          alt: 'Lingua notebook after refreshing dependent JavaScript cells, showing their code, execution status, dependency marker, and updated outputs',
          title: 'Notebooks that know what went stale',
          body: 'Mix code and Markdown, share state across cells, and keep old output visible when an edit invalidates downstream work. Lingua marks the affected cells and replays them only when you ask.',
        },
        {
          id: 'http-pipeline',
          availability: 'Free · web + desktop',
          alt: 'Lingua HTTP pipeline after a run against staging: two steps pass with captured values, the third fails its check on a degraded status, and the fourth is marked not reached',
          title: 'Turn requests into repeatable checks',
          body: 'Build HTTP requests, live SSE or WebSocket sessions, secret-aware environments, response captures, assertions, and named pipelines without moving an API workflow into another app.',
        },
        {
          id: 'project-terminal',
          availability: 'Desktop · trusted local shell',
          alt: 'Lingua project terminal in the synthetic polyglot-checkout project showing git status, a passing Vitest run, and node --version',
          title: 'Stay in context when a real shell is right',
          body: 'Open one explicit, project-rooted terminal session with a filtered environment and bounded transcript. Lingua names the trust boundary clearly: it is your real local shell, not a sandbox.',
        },
        {
          id: 'project-tests',
          availability: 'Desktop · local toolchains',
          alt: 'Lingua desktop app with a Vitest file open: results on each test line, the failing assertion at line 10 with received and expected values, the uncommitted change that broke it, and the Tests and Terminal tabs side by side',
          title: 'Detect and run the project’s own tests',
          body: 'Vitest, Jest, Pytest, Go, or Cargo results land in the Tests tab, grouped by file with the failing line. Run one file or one test again; execution stays no-shell and bounded.',
        },
        {
          id: 'local-mcp',
          availability: 'Desktop · local + read-only',
          alt: 'Lingua Local MCP settings with an active loopback endpoint, masked session token, authorized project, and four trust-boundary guarantees',
          title: 'Give trusted AI a smaller doorway',
          body: 'Expose only the project you opened through a loopback-only, session-token-protected MCP server. Its tools are read-only, capability-scoped, and revoked automatically when the project or app closes.',
        },
      ],
    },
    tour: {
      eyebrow: 'Inside the app',
      title: 'The actual product, doing actual work.',
      lede: 'No mockups below — every frame is a real build captured mid-task.',
      items: [
        {
          image: '/screenshots/tour/workspace-python.png',
          alt: 'Lingua running a Python script: typed answers in the column beside each line, the run meter in the dock, and timed prints in the Console',
          title: 'Run Python, read the answer beside each line',
          body: 'Pyodide boots in a worker. Each value lands in the answer column beside the line that made it, with its type. The run meter holds the elapsed time and your last seven runs, and the Console lists every print with its time into the run.',
        },
        {
          image: '/screenshots/tour/command-palette.png',
          alt: 'Command palette filtered by the query sql, showing the SQL workspace, escape tool, and SQL formatter',
          title: 'One palette for commands, templates, and utilities',
          body: 'Cmd+Shift+P opens on your three most recent tabs and files, each with the answer its last run left: 1.24 s, 12 rows, 200 OK. Type to search commands, snippets, templates, and every developer utility; Cmd+; brings back the commands you ran recently.',
        },
        {
          image: '/screenshots/tour/utilities.png',
          alt: 'Developer utilities workspace with the JSON formatter active: input panel, pretty-print controls, and a tree viewer',
          title: '31 utilities live next to your code',
          body: 'JSON formatter with a tree viewer, JWT debugger, mock data, hash and UUID generators — plus Utility Pipelines that chain them into one-click workflows. Each one runs locally in the same window, so quick tasks stop costing you a browser tab.',
        },
        {
          image: '/screenshots/tour/sql-workspace.png',
          alt: 'SQL workspace with an imported orders table in the Explorer, a formatted revenue-by-city query, and its result grid with in-cell bars below the editor',
          title: 'A full SQL workspace on DuckDB',
          body: 'Drop a CSV, JSON, or Parquet file and it becomes a queryable table on the bundled DuckDB engine — results grid, one-keystroke query formatting, and per-column profiling included. Your local Run Ledger is queryable from here too.',
        },
        {
          image: '/screenshots/tour/http-workspace.png',
          alt: 'HTTP workspace showing a GET request with query params and a 200 OK JSON response as a foldable tree',
          title: 'An HTTP client without the browser-tab tax',
          body: 'Requests, query params, auth, environments, and response capture live in one workspace tab. Send, then fold, search and capture values from the JSON body, with status, timing, and size right where you code. On desktop, Timing splits a request into DNS, connect, TLS, waiting and download; offline, Send waits, reads go out when the connection returns and writes wait for Send now.',
        },
        {
          image: '/screenshots/tour/settings-privacy.png',
          alt: 'Privacy settings page: section chips for Run Ledger, Local data, Network, Recent activity and Redaction, anonymous usage analytics off, the sensitive HTTP header list, and Run Ledger off',
          title: 'Privacy is a settings page, not a promise',
          body: 'Telemetry ships off and stays off until you flip it. The Run Ledger records locally, sensitive headers are redacted by name, and the redaction preview shows exactly what would leave your machine — nothing.',
        },
      ],
    },
    ai: {
      eyebrow: 'AI assistance · Pro',
      title: 'AI that never sends your code without asking.',
      lede: 'Opt-in, bring-your-own-key, and local-first. Point it at a local model (Ollama, LM Studio) and your code never leaves the machine — or use any OpenAI-compatible endpoint. Lingua ships no default key and makes no background calls; every request shows you the exact payload first.',
      shot: {
        image: '/screenshots/tour/ai-explain.png',
        alt: 'Explain panel beside a failed JavaScript run: the answer explains reading a property of null, proposes a guarded fix in a code block, and offers Apply and re-run',
        caption:
          'The panel opens beside your code and previews the exact payload before anything is sent. Apply & re-run patches the fix behind a diff you approve. The answer here is a sample.',
      },
      cards: [
        {
          icon: 'wand-sparkles',
          title: 'Explain this error',
          body: 'When a run fails — a notebook cell, the console, a SQL query, an HTTP request — one click explains what went wrong and streams a fix, aware of where your code actually ran. Ask follow-up questions in the same thread.',
        },
        {
          icon: 'refresh-cw',
          title: 'Apply & re-run',
          body: 'When the answer proposes a fix, apply it behind a full diff preview — replacing your code never happens blind — and Lingua re-runs it. Error → explain → apply → green.',
        },
        {
          icon: 'database',
          title: 'Ask AI for SQL',
          body: 'Describe a query in plain English and get DuckDB SQL back. Only the live schema is sent — never your rows — and you review the query before it runs.',
        },
        {
          icon: 'lock',
          title: 'Local-first & private',
          body: 'A local model means code never leaves your device. Obvious secrets are redacted before the preview, and the key stays on your device — never in exports, capsules, share links, or telemetry.',
        },
      ],
    },
    languageMatrix: {
      eyebrow: 'Language matrix',
      title: 'Honest support across 12 languages.',
      lede: 'Six languages execute today. Six more are useful for opening, reading, and lint-adjacent workflows, but they are not runnable yet.',
      columns: {
        language: 'Language',
        status: 'Status',
        runtime: 'Runtime',
        tier: 'Access',
      },
      runnable: 'Runnable',
      viewOnly: 'View-only',
      statuses: {
        runnable: 'runnable',
        viewOnly: 'view-only',
      },
      access: {
        free: 'Free',
        pro: 'Pro',
        allTiers: 'All tiers',
      },
      notes: {
        js: 'Worker runtime',
        ts: 'esbuild-wasm → Worker',
        py: 'Pyodide v0.29.5 vendored',
        ruby: 'Ruby WASM or system Ruby',
        go: 'Local Go toolchain',
        rust: 'Local Rust toolchain',
        monaco: 'Monaco syntax view',
      },
      aria: 'Lingua language support',
    },
    utilities: {
      eyebrow: 'Developer utilities',
      title: '31 panels, built in.',
      lede: 'The browser tabs that usually orbit a code runner — JSON formatter, regex, JWT, diff, hash, cron, color, the lot — already live inside Lingua.',
      aria: 'Built-in developer utilities',
    },
    pricingTeaser: {
      eyebrow: 'Pricing',
      title: 'Four tiers, shown without the pricing-page ceremony.',
      lede: 'The home page only needs the shape: Free is useful, Monthly unlocks the heavier runners, Pro is the pay-once tier, and Team is seat-based.',
      tiers: [
        {
          name: 'Free',
          price: '$0',
          tag: 'Default',
          desc: 'Three tabs, five snippets, JS / TS / Python / Ruby, single-shot utilities. No license needed.',
        },
        {
          name: 'Monthly',
          price: '$5 / mo',
          tag: 'Subscription',
          desc: 'Unlimited tabs and snippets, Go and Rust, notebooks, local AI, and saved workflows/history.',
        },
        {
          name: 'Pro',
          ...proCopy.teaser,
        },
        {
          name: 'Team',
          price: '$7 / seat / mo',
          tag: 'Per seat',
          desc: teamCopy.teaserDesc,
        },
      ],
    },
    privacyCallout: {
      title: 'Telemetry off by default. Network actions stay explicit.',
      bodyStart:
        'Telemetry excludes source and project paths. HTTP requests and remote AI send the payloads you choose to their endpoints; review them before sending. Read the',
      link: 'privacy page',
      bodyEnd: 'for what telemetry contains.',
    },
    finalCta: {
      title: 'Throw your next 10-line script at it.',
      body: 'One install. Six languages. No project to spin up.',
    },
  },
  pricing: {
    title: 'Pricing — Lingua',
    description:
      `Free, Monthly at $5/mo, ${proCopy.seoPro}, and Team at $7/seat/mo. Offline-verified license keys. Free paid access for verified students and educators.`,
    eyebrow: 'Pricing',
    heading: 'Four tiers. Pay only for what you need.',
    lede: `Monthly is a $5/month subscription. ${proCopy.ledePro} renew only if you want later releases. Team is a $7/seat/month subscription with one shared team key and invoicing. Free covers three-tab scratchpads forever. License keys verify offline.`,
    trialCallout: {
      text: 'First time? Try Pro free for 14 days — no credit card.',
      linkText: 'How to start →',
    },
    faqHeading: 'Frequently asked',
    footnoteStart: 'Lingua is source-available, not open source — see the',
    footnoteLink: 'licensing page',
    footnoteEnd: 'for the exact scope of what you can do with the code.',
    table: {
      mostPopular: 'Most popular',
      regularPriceLabel: 'Regular price',
      disabled: 'Checkout coming soon',
      disabledTitle:
        'Checkout URL not configured yet — set PUBLIC_POLAR_CHECKOUT_* env vars in Cloudflare Pages',
      educationTitle: 'Education',
      education:
        'Free Pro for one year, renewable. Open Lingua → Settings → Account → License → Educational license, enter your school email (any .edu domain plus .ac.uk, .edu.mx, .edu.au, .edu.ca, .edu.br, .ac.in), and confirm with the magic link we send. The token arrives by email and pastes itself into the app.',
      tiers: [
        {
          id: 'free',
          name: 'Free',
          price: '$0',
          cadence: 'forever',
          bestFor: 'Trying Lingua across core languages',
          features: [
            '3 open tabs at a time',
            'Up to 5 saved snippets',
            '3 saved database connections (desktop)',
            'JavaScript, TypeScript, Python, Ruby runners',
            'All single-shot developer utilities',
            'Monaco editor + syntax highlighting',
            'Keyboard shortcut editor',
            'Execution timeline, last 20 steps',
          ],
          cta: 'Download Lingua',
        },
        {
          id: 'pro',
          name: 'Monthly',
          price: '$5',
          cadence: '/ month',
          bestFor: 'Developers running real multi-language work',
          features: [
            'Everything in Free',
            'Unlimited tabs, snippets and saved database connections',
            'Go and Rust runners',
            'JavaScript, TypeScript, Python, and SQL notebooks',
            'Local-first AI with your own endpoint and key',
            'Compare runs, the full execution timeline and utility workflows',
            'Every update while subscribed',
          ],
          cta: 'Buy Monthly',
        },
        {
          id: 'pro_lifetime',
          name: 'Pro',
          ...proCopy.table,
          cadence: 'one-time',
          bestFor: 'Perpetual license + 12 months of updates included',
          features: [
            'Everything in Monthly',
            'Perpetual license — paid tier never expires',
            '12 months of updates included',
            'Optional renewal for later updates',
            'Priority email support during the update window',
          ],
          cta: 'Buy Pro',
        },
        {
          id: 'team',
          name: 'Team',
          price: '$7',
          cadence: '/ seat / month',
          bestFor: 'Monthly subscription for teams and agencies',
          features: teamCopy.tableFeatures,
          cta: 'Buy Team',
        },
      ],
    },
    faq: [
      {
        q: "What's your refund policy?",
        a: 'All paid tiers are refundable within 14 days of the initial purchase, no questions asked. Email <a href="mailto:hello@linguacode.dev">hello@linguacode.dev</a> with your order number. Monthly and Team can also be cancelled anytime to stop the next renewal.',
      },
      {
        q: 'Does Lingua work offline?',
        a: 'Desktop core editing and bundled JS, TS, Python, and Ruby runtimes work offline; Go and Rust need installed local toolchains. License tokens verify offline. The <a href="https://app.linguacode.dev">browser app</a> needs a first online load; its service worker can reuse cached app assets, but an uncached asset or new version may need the network. HTTP requests, remote AI, trial signup, and other online services still need connectivity in either edition.',
      },
      {
        q: 'Can the local MCP server or CLI run my code?',
        a: 'Desktop local MCP exposes only bounded read-only project tools after you authorize a root; it never runs code. The separate CLI can validate a Run Capsule without executing it. Its explicit replay and run commands do execute trusted code with your operating-system permissions. See the <a href="/cli/ai-agents">agent integration guide</a>.',
      },
      {
        q: 'Can I try Pro before paying?',
        a: 'Yes — 14 days, no credit card. Open Lingua, go to <em>Settings → Account → License → Try Lingua Pro free for 14 days</em>, enter your email, and click <em>Start free trial</em>. The token activates automatically (no manual paste). One trial per email and per device.',
      },
      {
        q: 'How does the education program work?',
        a: 'Verified students and educators get free Pro for one year, renewable. Open Lingua → <em>Settings → Account → License → Educational license</em>, enter your school email (any <code>.edu</code> domain plus <code>.ac.uk</code>, <code>.edu.mx</code>, <code>.edu.au</code>, <code>.edu.ca</code>, <code>.edu.br</code>, and <code>.ac.in</code>), and confirm with the magic link we send you. The token arrives by email and pastes itself into the app.',
      },
      {
        q: 'Can I move my license between machines?',
        a: 'Yes. A Pro license is bound to a small set of devices (currently three). When you buy a new machine, deactivate the old one from Settings → Account → License — the license server frees the slot immediately. Signature checks stay offline, so a launch never waits on the server.',
      },
      {
        q: 'What happens after my one-time Pro updates end?',
        a: 'Your paid features stay unlocked forever. The one-time Pro purchase includes 12 months of new releases; renewal is optional if you want to keep your update eligibility current. Your signed token continues to work offline.',
      },
    ],
  },
  docs: {
    label: 'Docs',
    navLabel: 'Docs navigation',
    navToggle: 'Browse docs',
    titleSuffix: 'Lingua docs',
    onThisPage: 'On this page',
    prevPage: 'Previous',
    nextPage: 'Next',
    cliCallout: 'Looking for terminal automation and Run Capsules?',
    cliCalloutLink: 'Browse CLI docs',
    groups: {
      start: 'Get started',
      workspaces: 'Workspaces',
      guide: 'Guides',
      reference: 'Reference',
    },
    search: {
      label: 'Search documentation',
      placeholder: 'Search guides, shortcuts, SQL, HTTP…',
      hint: 'Press / to search',
      noResults: 'No matching documentation.',
      clear: 'Clear search',
      results: 'Search results',
    },
    copy: {
      label: 'Copy',
      success: 'Copied',
      error: 'Copy failed',
    },
    comingSoon: [] as Array<{ id: string; title: string }>,
  },
  cli: {
    label: 'Lingua CLI',
    titleSuffix: 'Lingua CLI docs',
    navLabel: 'CLI documentation',
    navToggle: 'Browse CLI guides',
    onThisPage: 'On this page',
    search: {
      label: 'Search CLI documentation',
      placeholder: 'Search commands, flags, and examples…',
      hint: 'Press / to search',
      noResults: 'No matching CLI documentation.',
      clear: 'Clear search',
      results: 'Search results',
    },
    copy: {
      label: 'Copy',
      success: 'Copied',
      error: 'Copy failed',
    },
    groups: {
      start: 'Get started',
      guides: 'How-to guides',
      automation: 'Automation',
      reference: 'Reference',
    },
    releaseNote:
      'Install the CLI with Homebrew on macOS, use @linguacode/cli through npm or npx, or build it from source. Pin a version for automation.',
  },
  seo: {
    download: 'Download Lingua',
    pricing: 'See pricing',
    offerDescription: 'Free tier with paid Monthly / Pro / Team upgrades',
  },
  legal: {
    label: 'Legal',
    lastUpdated: 'Last updated',
    englishAuthority: '',
  },
  releases: {
    title: 'Releases — Lingua',
    description: (version: string, date: string) =>
      `Latest stable release of Lingua: v${version}, published ${date}. Downloads for macOS, Windows, and Linux with SHA256SUMS.txt.`,
    eyebrow: 'Releases',
    stableBadge: 'Latest stable',
    stablePublished: 'Stable channel · published',
    whatsNew: (version: string) => `Highlights in v${version}`,
    whatsNewLede: 'Key capabilities and fixes in this release, pulled from CHANGELOG.md.',
    fullChangelog: 'Read full changelog',
    allChanges: (version: string, count: number) => `Read all ${count} changes in v${version}`,
    githubRelease: 'View on GitHub',
    olderTitle: 'Previous releases',
    olderLede: 'Earlier stable releases with their change summaries and direct changelog anchors.',
    older: (count: number) => `Older releases (${count})`,
    browseAllChangelog: (count: number) => `Browse all ${count} releases in the changelog`,
    viewInChangelog: (version: string) => `Full v${version} notes`,
    zeroReleasesError:
      'Release manifest came back empty — refusing to ship an empty downloads page.',
    dates: {
      locale: 'en-US',
      long: { year: 'numeric', month: 'long', day: 'numeric' } as Intl.DateTimeFormatOptions,
      short: { year: 'numeric', month: 'short', day: 'numeric' } as Intl.DateTimeFormatOptions,
    },
    categories: {
      added: 'Added',
      changed: 'Changed',
      fixed: 'Fixed',
      security: 'Security',
      performance: 'Performance',
      highlights: 'Highlights',
      other: 'Other',
    },
    downloadMatrix: {
      detectedBadge: 'Your OS',
      products: {
        desktop: {
          title: 'Desktop app',
          description: 'Choose this for the graphical editor and console. Native execution also needs the runtime for your language.',
        },
        cli: {
          title: 'Terminal tool (CLI)',
          description: 'For terminal commands, without a graphical editor. Running code needs its language runtime, including Node.js 26 for JavaScript and TypeScript.',
        },
        other: { title: 'Other downloads', description: 'Check the filename and release notes before choosing.' },
      },
      trustTitle: 'Verification & supply chain',
      sbomLabel: 'SBOM (CycloneDX)',
      licensesLabel: 'Third-party licenses',
      verifySummary: 'Verify your download',
      downloadAlongside: 'Download',
      thenRun: 'alongside your installer, then run:',
      verifyNote:
        'macOS and Linux ship with shasum. On Windows use certutil -hashfile <file> SHA256 and compare against the listing.',
      checksumsLabel: 'Checksum file',
      comingSoon: 'Coming soon',
      copy: {
        label: 'Copy',
        success: 'Copied',
        error: 'Copy failed',
      },
      arch: {
        arm64: 'Apple Silicon / arm64',
        x64: 'Intel / x64',
        universal: 'Universal',
      },
      platformNotes: {
        windows:
          'Not code-signed yet, so Windows shows a "Windows protected your PC" screen on first run. Choose More info, then Run anyway. The checksum below is how you verify the file is the one we published.',
      },
    },
  },
  changelog: {
    title: 'Roadmap & changelog — Lingua',
    description: "Lingua's product direction, active investments, and stable release history.",
    eyebrow: 'Roadmap & changelog',
    heading: 'Planned. In progress. Shipped.',
    ledeBefore: 'A curated view of where Lingua is heading and what is actively improving.',
    ledeAfter: 'Shipped history is generated from CHANGELOG.md at every build.',
    planned: 'Planned',
    inProgress: 'In progress',
    brewing: 'Brewing',
    shipped: 'Shipped',
    latestBadge: 'Latest',
    downloadVersion: (version: string) => `Download v${version}`,
    controls: {
      searchLabel: 'Filter changelog',
      searchPlaceholder: 'Search features, fixes, SQL, terminal, Go…',
      clearSearch: 'Clear',
      allCategories: 'All',
      expandAll: 'Expand all releases',
      collapseAll: 'Collapse older releases',
      showingAll: (releases: number) => `${releases} stable releases`,
      showingFiltered: (releases: number, items: number) =>
        `${releases} matching ${releases === 1 ? 'release' : 'releases'} · ${items} ${items === 1 ? 'change' : 'changes'}`,
      noMatchesTitle: 'No matching changes',
      noMatchesBody: 'Try another keyword or clear the category filter.',
      resetFilters: 'Reset filters',
      showMoreItems: (count: number, section: string) => `Show ${count} more in ${section}`,
      versionIndexTitle: 'Versions',
      categories: {
        added: 'Added',
        changed: 'Changed',
        fixed: 'Fixed',
        security: 'Security',
        performance: 'Performance',
        highlights: 'Highlights',
        other: 'Other',
      },
    },
    stats: {
      planned: 'planned',
      inProgress: 'in progress',
      stableReleases: 'stable releases',
    },
    aria: {
      roadmapTotals: 'Roadmap totals',
      jumpToSection: 'Jump to section',
      breakingChange: 'Breaking change',
    },
    phase1: {
      eyebrow: 'Direction',
      title: 'Planned',
      lede: 'Product areas we intend to explore after the current foundations are ready.',
    },
    phase2: {
      eyebrow: 'Building',
      title: 'In progress',
      lede: 'Capabilities with useful behavior today and a clearly defined next level of completeness.',
    },
    phaseBrewing: {
      eyebrow: 'Brewing',
      titlePrefix: 'Since',
      lede: "User-visible commits sitting on main that haven't been bundled into a stable release yet. Pulled straight from git log — no marketing edit in the middle.",
      hidden: (count: number) =>
        `Plus ${count} infrastructure / docs / test commits hidden from this view. Browse the full log on`,
      github: 'GitHub',
    },
    phase3: {
      eyebrow: 'History',
      title: 'Shipped',
      lede: 'Stable releases on the public channel. Pulled from CHANGELOG.md at every build — never typed by hand.',
    },
    dateLocale: 'en',
    months: [
      'January',
      'February',
      'March',
      'April',
      'May',
      'June',
      'July',
      'August',
      'September',
      'October',
      'November',
      'December',
    ],
  },
  press: {
    title: 'Press kit — Lingua',
    description:
      'Boilerplate descriptions, founder bio, pricing summary, and the press kit ZIP download. For journalists and partners writing about Lingua.',
    eyebrow: 'Press',
    heading: 'Press kit',
    lede: 'Everything you need to write about Lingua honestly: drop-in copy at three lengths, founder bio, pricing context, and a contact address. The ZIP bundles the editorial kit and the logo files.',
    downloadZip: 'Download press kit (ZIP)',
    contact: 'Press contact',
    contactMetaStart: 'Press contact —',
    contactMetaEnd:
      'For exclusive embargoed access ahead of a release, please give us at least 72 hours notice.',
    sections: [
      {
        title: 'About Lingua — 25 words',
        body: 'Lingua is a multi-language desktop code runner — JavaScript, TypeScript, Python, Ruby, Go, and Rust in one offline-first Monaco-powered app.',
      },
      {
        title: 'About Lingua — 50 words',
        body: 'Lingua is a commercial desktop code runner built for developers who juggle multiple languages in one day. JavaScript, TypeScript, Python, Ruby, Go, and Rust run inside one offline-first app with Monaco Editor, built-in developer utilities, snippets, and templates. Source-available, paid tiers unlock via offline-verified license keys.',
      },
      {
        title: 'About Lingua — 150 words',
        body: 'Lingua is a commercial multi-language desktop code runner. JavaScript, TypeScript, Python, Ruby, Go, and Rust are first-class citizens — each with its own runner, templates, and inline results — and they live inside the same offline-first Monaco-powered app. Developer utilities (JSON formatter, regex tester, Base64, UUID, hash, timestamp converter, JWT decoder, color converter, diff viewer) are built in, so the app replaces the half-dozen browser tabs that usually sit alongside a code runner. Snippets, project indexing, quick-open, project search, and customizable shortcuts keep the workflow fast. Paid tiers (Monthly, one-time Pro, Team per seat) unlock via a signed license key verified offline — startup never waits on a server. Education access is free for verified students and teachers. The repository is source-available for evaluation and contributor review under FSL-1.1-MIT.',
      },
      {
        title: 'Founder bio — 40 words',
        body: "I'm Johnny Young, the solo developer behind Lingua. I built the app after spending too many afternoons juggling browser tabs for Go, TypeScript, Python, and Rust snippets. Lingua pulls them into one Monaco-powered desktop app.",
      },
      {
        title: 'Founder bio — 100 words',
        body: "I'm Johnny Young, the solo developer behind Lingua. I started building multi-language tooling because I wanted one desktop app that could run a Go snippet, a Python function, a TypeScript proof-of-concept, and a Rust benchmark without opening five different web playgrounds. Lingua is the result: a Monaco-powered code runner that treats each language as a first-class citizen, ships built-in developer utilities, and stays offline-first so it works on a plane. I'm releasing it as a commercial source-available product — paid tiers unlock via offline-verified license keys, education access is free.",
      },
    ],
    pricing: {
      title: 'Pricing',
      bodyStart:
        `Four tiers — Free, Monthly at $5/mo, ${proCopy.pressPro}, Team at $7/seat/mo. Education is free for verified students and educators. See the`,
      link: 'full pricing page',
      bodyEnd: 'for what each tier unlocks.',
    },
    constraints: {
      title: 'Honest constraints',
      intro: 'Things to flag in writeups, in fairness to readers:',
      items: [
        "Lingua is source-available, not open source. Please don't describe it as MIT, Apache, or GPL.",
        'License signatures verify offline. With a license applied, the desktop app refreshes its status with the license server in the background at launch; that check never blocks startup, and an unreachable server falls back to the locally verified license.',
        'Six languages run today. Six more are tracked but not yet shipped.',
        'The desktop app runs fully offline. The web build needs network for the first page load.',
      ],
    },
    assets: {
      title: 'Brand assets',
      usage:
        'Always lower case and italic, with the dot in pulse #00BFDF. Set it on Ink or white, or the one-color version on pulse, with half an x-height of clear space on every side.',
      files: {
        'wordmark.svg': 'Wordmark for light grounds (SVG)',
        'wordmark-inverse.svg': 'Wordmark for Ink grounds (SVG)',
        'wordmark-mono.svg': 'One-color wordmark (SVG)',
        'mark-mono.svg': 'One-color mark (SVG)',
        'icon.png': 'App icon, 1024 px (PNG)',
      },
    },
  },
} as const;
