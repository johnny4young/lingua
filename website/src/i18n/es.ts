import { proOffer, type ProOffer } from '../data/proPricing.ts';
import { teamPlan, type TeamPlan } from '../data/teamPricing.ts';
import type { ShowcaseThemeId } from '../lib/showcaseThemes.ts';

/** Pro copy that changes when the Early Adopter offer ends. */
export function proOfferCopy(offer: ProOffer) {
  const { active, price, regularPrice } = offer;
  const date = offer.endsOn.es;
  return {
    teaser: {
      price: `${price} una vez`,
      tag: active ? 'Early Adopter' : 'Pago único',
      desc: active
        ? `Licencia perpetua + 12 meses de actualizaciones incluidos. Precio Early Adopter hasta el ${date} (regular ${regularPrice}).`
        : 'Licencia perpetua + 12 meses de actualizaciones incluidos.',
      ...(active ? { originalPrice: regularPrice } : {}),
    },
    table: {
      price,
      ...(active
        ? {
            originalPrice: regularPrice,
            promoTag: 'Early Adopter',
            promoNote: `Válido hasta el ${date}`,
          }
        : {}),
    },
    seoPro: active
      ? `Pro a ${price} Early Adopter (regular ${regularPrice} pago único, hasta el ${date})`
      : `Pro a ${price} una vez`,
    ledePro: active
      ? `Pro cuesta ${price} una vez para Early Adopters hasta el ${date} (regular ${regularPrice}) por una licencia perpetua y 12 meses de actualizaciones;`
      : `Pro cuesta ${price} una vez por una licencia perpetua y 12 meses de actualizaciones;`,
    pressPro: active
      ? `Pro a ${price} Early Adopter hasta el ${date} (regular ${regularPrice} pago único)`
      : `Pro a ${price} una vez`,
    licensingFee: active
      ? `${price} precio Early Adopter hasta el ${date}; regular ${regularPrice}`
      : price,
  };
}

/** Copy de Team que sigue a POLAR_TEAM_DEVICE_LIMIT. */
export function teamPlanCopy(plan: TeamPlan) {
  return {
    teaserDesc: `Suscripción (no perpetua) con una clave compartida de equipo (${plan.devicesPerSeat} dispositivos por asiento) y facturación.`,
    tableFeatures: [
      'Todo lo de Mensual',
      `Una clave compartida de equipo (${plan.devicesPerSeat} dispositivos por asiento)`,
      'Activa mientras estés suscrito — cancela cuando quieras (no perpetua)',
      'Facturación',
    ],
  };
}

const proCopy = proOfferCopy(proOffer());
const teamCopy = teamPlanCopy(teamPlan());

export const es = {
  common: {
    languageSelect: 'Idioma',
    themeToggle: 'Cambiar tema',
    skipToContent: 'Saltar al contenido',
    homeAria: 'Inicio de Lingua',
    primaryNav: 'Navegación principal',
    mobilePrimaryNav: 'Navegación móvil',
    openMenu: 'Abrir menú',
    github: 'GitHub',
    sourceOnGitHub: 'Código en GitHub',
    download: 'Descargar',
    downloadLingua: 'Descargar Lingua',
    downloadForDesktop: 'Descargar para desktop',
    viewOnGitHub: 'Ver en GitHub',
    tryInBrowser: 'Pruébalo en el navegador',
    tryInBrowserNote: 'Sin instalar — corre en tu navegador',
    browseDocs: 'Ver documentación',
    seePricing: 'Ver precios',
    seeFullComparison: 'Ver comparación completa',
    comingSoon: 'Próximo',
    external: 'externo',
  },
  nav: {
    features: 'Funciones',
    cli: 'CLI',
    pricing: 'Precios',
    docs: 'Docs',
    releases: 'Descargas',
    changelog: 'Cambios',
  },
  footer: {
    product: 'Producto',
    resources: 'Recursos',
    company: 'Compañía',
    tagline: 'Runner multi-lenguaje para tu escritorio.',
    meta: 'Source-available. Telemetría desactivada por defecto. Creado por un desarrollador independiente.',
    copyright: 'Lingua. Source-available bajo FSL-1.1-MIT.',
    rssLabel: 'RSS',
    rssAria: 'Feed RSS de versiones de Lingua',
    newsletter: {
      heading: 'Novedades de versiones',
      emailLabel: 'Correo electrónico',
      emailPlaceholder: 'tu@correo.com',
      crossPromo: 'También avísame cuando lance nuevas apps',
      submit: 'Suscribirme',
      submitting: 'Suscribiendo…',
      invalidEmail: 'Ingresa un correo electrónico válido.',
      missingVerification: 'Completa la verificación primero.',
      success: 'Revisa tu correo para confirmar tu suscripción.',
      errorPrefix: 'No se pudo completar la suscripción. Intenta de nuevo o sigue el feed ',
      errorSuffix: '.',
      turnstileErrorPrefix: 'No se pudo cargar la verificación. Sigue las versiones por ',
      turnstileErrorSuffix: '.',
      disabledPrefix: 'Las suscripciones por correo no están activas en esta compilación. Sigue las versiones por ',
      disabledSuffix: '.',
      rssLink: 'RSS',
    },
    links: {
      home: 'Inicio',
      features: 'Funciones',
      compare: 'Comparar',
      pricing: 'Precios',
      releases: 'Descargas',
      changelog: 'Cambios',
      gettingStarted: 'Primeros pasos',
      cli: 'Documentación del CLI',
      source: 'Código en GitHub',
      runInBrowser: 'Abrir en navegador',
      privacy: 'Privacidad',
      security: 'Seguridad',
      licensing: 'Licencias',
      terms: 'Términos',
      press: 'Prensa',
    },
  },
  home: {
    title: 'Lingua — runner multi-lenguaje para tu escritorio',
    hero: {
      eyebrow: 'Del fragmento a la evidencia reproducible',
      headline: ['Ejecuta código.', 'Detecta el error.', 'Comparte'],
      headlineSuffix: 'la',
      headlineEnd: 'evidencia.',
      lede: 'Prueba una idea sin crear un proyecto. Revisa el resultado y los errores; después entrega una ejecución revisada en un archivo que puedes validar antes de reproducir. El navegador y la app de escritorio tienen límites distintos.',
      demoLink: 'Sigue la demo reproducible',
      availabilityLabel: 'Qué funciona en cada edición',
      browserAvailability: 'Navegador · JS, TS, Python y Ruby en Free; sin Go ni Rust del equipo.',
      desktopAvailability: 'Escritorio · Go y Rust requieren toolchains locales y una licencia de pago.',
      capsuleAvailability: 'Cápsulas · exporta la última ejecución en Free; el historial ampliado es de pago.',
      proofLabel: 'Datos del producto Lingua',
      proof: [
        { value: '6', label: 'lenguajes ejecutables' },
        { value: '31', label: 'utilidades developer' },
        { value: '0', label: 'telemetría antes del consentimiento' },
      ],
      bullets: [
        'Runtime Node en desktop — require() de los node_modules de tu proyecto.',
        'IA local-first — explica errores y aplica fixes, opt-in y con tu clave.',
        'Pyodide incluido — Python corre offline.',
        'Telemetría desactivada por defecto.',
      ],
      os: {
        generic: 'Descargar Lingua',
        macos: 'Descargar para macOS',
        windows: 'Descargar para Windows',
        linux: 'Descargar para Linux',
      },
    },
    heroCode: {
      context: 'scratch local',
      runtimeStatus: 'RUNTIME LOCAL',
      themeSwitcherLabel: 'Apariencia y tema de la vista previa',
      themes: {
        dark: 'Oscuro',
        light: 'Claro',
        'nord-night': 'Nord Night',
        dracula: 'Dracula',
        'solarized-light': 'Solarized',
      } satisfies Record<ShowcaseThemeId, string>,
      footer: [
        { code: '01', title: 'Monaco', detail: 'Sintaxis y errores en línea' },
        { code: '02', title: 'Offline', detail: 'Pyodide y WASM incluidos' },
        { code: '03', title: 'Privado', detail: 'Sin cuenta obligatoria' },
      ],
    },
    why: {
      eyebrow: 'Por qué Lingua',
      title: 'Todo esto lo puedes verificar antes de confiar en la instalación.',
      cards: [
        {
          icon: 'package',
          title: 'Seis lenguajes, un binario',
          body: 'JavaScript, TypeScript, Python, Ruby, Go y Rust viven en la misma ventana con Monaco. Sin crear un proyecto solo para validar una idea.',
        },
        {
          icon: 'wifi-off',
          title: 'Python sin internet',
          body: 'Pyodide v0.29.5 viene dentro del binario desktop. Abre Lingua en un avión, escribe Python y ejecuta. La versión web hace lo mismo después de la primera carga.',
        },
        {
          icon: 'terminal',
          title: 'Node de verdad, no un sandbox de juguete',
          body: 'Cambia una pestaña JS o TS al runtime Node de desktop y tienes lo real: fs, path, http y require() de cada paquete que ya está en los node_modules de tu proyecto. Lingua ejecuta Node directamente — nunca a través de un shell — con un entorno de variables restringido a una allow-list.',
        },
        {
          icon: 'shield-check',
          title: 'Telemetría desactivada por defecto',
          body: 'La telemetría anónima permanece desactivada hasta que das consentimiento y excluye código y rutas de proyecto. Las solicitudes HTTP y la IA remota usan los endpoints que eliges; revisa sus payloads antes de enviarlos.',
        },
        {
          icon: 'git-compare',
          title: 'Historial de ejecución con diffs',
          body: 'Las ejecuciones anteriores quedan cerca del editor, para que un scratchpad rápido también muestre qué cambió entre intentos.',
        },
      ],
    },
    compare: {
      eyebrow: 'Comparación honesta',
      capability: 'Capacidad',
      chooseLingua: 'Elige Lingua cuando',
      chooseOther: 'Elige {competitor} cuando',
      cta: 'Prueba Lingua en tu navegador',
      ctaNote: 'Sin instalar, sin cuenta.',
      backToAll: 'Todas las comparaciones',
      indexTitle: 'Cómo se compara Lingua',
      indexLede:
        'Comparativos honestos y verificables con las herramientas contra las que los developers realmente sopesan Lingua. Cada uno dice con claridad cuándo la otra herramienta es la mejor opción.',
      indexCardCta: 'Leer la comparación',
      vsLabel: 'Lingua vs',
    },
    trust: {
      aria: 'Lo que puedes verificar sobre Lingua',
      notarized: 'Notarizado por Apple',
      sourceAvailable: 'Source-available',
      noTelemetry: '0 telemetría por defecto',
      checksums: 'Checksums SHA-256 publicados',
      velocity: '{count} releases desde {since}',
    },
    whatsNew: {
      eyebrow: 'Ya disponible en Lingua',
      title: 'Seis flujos que definen Lingua hoy.',
      releaseTitle: 'Seis flujos que definen Lingua 1.0.',
      lede: 'Capturados desde builds reales, no desde mockups. Cada flujo indica dónde funciona y cuándo necesita Pro; el registro técnico completo vive en el changelog.',
      cta: 'Lee el changelog completo',
      latest: {
        label: 'Nuevo en',
        cta: 'Descarga o lee las notas del release',
      },
      history: {
        title: 'Cada release antes de este',
        lede: 'Un historial constante de progreso local-first. Expande cualquier versión para ver sus destacados.',
        featuresLabel: 'features',
        featureLabel: 'feature',
        olderSummary: '{count} releases anteriores',
        olderSummarySingle: '{count} release anterior',
      },
      items: [
        {
          id: 'debugger',
          availability: 'Free · web + escritorio',
          alt: 'Depurador JavaScript de Lingua pausado en un punto de interrupción condicional, con logpoint, expresión observada, variables y controles de avance',
          title: 'Pausa el código sin salir del editor',
          body: 'Agrega pausas, condiciones y logpoints en el gutter de Monaco; luego recorre JavaScript o TypeScript con expresiones observadas, variables y pila de llamadas en una superficie acotada.',
        },
        {
          id: 'notebook',
          availability: 'Pro · web + escritorio',
          alt: 'Notebook de Lingua después de actualizar celdas JavaScript dependientes, con código, estado de ejecución, marcador de dependencia y resultados renovados',
          title: 'Notebooks que saben qué quedó desactualizado',
          body: 'Combina código y Markdown, comparte estado entre celdas y conserva los resultados anteriores cuando una edición invalida trabajo posterior. Lingua marca las celdas afectadas y solo las repite cuando tú lo pides.',
        },
        {
          id: 'http-pipeline',
          availability: 'Free · web + escritorio',
          alt: 'Pipeline HTTP de Lingua tras una ejecución contra staging: dos pasos pasan con valores capturados, el tercero falla su verificación por un estado degradado y el cuarto queda como no alcanzado',
          title: 'Convierte solicitudes en verificaciones repetibles',
          body: 'Crea solicitudes HTTP, sesiones SSE o WebSocket en vivo, entornos que protegen secretos, capturas, aserciones y pipelines con nombre sin mover el flujo de API a otra aplicación.',
        },
        {
          id: 'project-terminal',
          availability: 'Escritorio · shell local confiable',
          alt: 'Terminal de proyecto de Lingua en el proyecto sintético polyglot-checkout con git status, una ejecución de Vitest que pasa y node --version',
          title: 'Mantén el contexto cuando necesitas un shell real',
          body: 'Abre una sesión de terminal explícita en la raíz del proyecto, con entorno filtrado y transcripción acotada. Lingua nombra el límite de confianza con claridad: es tu shell local real, no una caja de arena.',
        },
        {
          id: 'project-tests',
          availability: 'Escritorio · toolchains locales',
          alt: 'App de escritorio de Lingua con un archivo de Vitest abierto: resultados en cada línea de prueba, la aserción fallida en la línea 10 con los valores recibido y esperado, el cambio sin confirmar que la rompió y las pestañas Pruebas y Terminal lado a lado',
          title: 'Detecta y ejecuta las pruebas del proyecto',
          body: 'Los resultados de Vitest, Jest, Pytest, Go o Cargo llegan a la pestaña Pruebas, agrupados por archivo con la línea que falla. Vuelve a ejecutar un archivo o una prueba; la ejecución sigue acotada y sin shell.',
        },
        {
          id: 'local-mcp',
          availability: 'Escritorio · local + solo lectura',
          alt: 'Configuración MCP local de Lingua con endpoint loopback activo, token de sesión oculto, proyecto autorizado y cuatro garantías del límite de confianza',
          title: 'Dale a una IA confiable una puerta más pequeña',
          body: 'Expón solo el proyecto que abriste mediante un servidor MCP loopback protegido por un token de sesión. Sus herramientas son de solo lectura, limitadas por capacidad y se revocan al cerrar el proyecto o la app.',
        },
      ],
    },
    tour: {
      eyebrow: 'Dentro de la app',
      title: 'El producto real, haciendo trabajo real.',
      lede: 'Abajo no hay mockups — cada cuadro es un build real capturado a mitad de tarea.',
      items: [
        {
          image: '/screenshots/tour/workspace-python-es.png',
          alt: 'Lingua corriendo un script Python: respuestas con su tipo en la columna junto a cada línea, el medidor de ejecución en el dock y los print con su tiempo en la Consola',
          title: 'Corre Python y lee la respuesta junto a cada línea',
          body: 'Pyodide arranca en un worker. Cada valor llega a la columna de respuestas junto a la línea que lo produjo, con su tipo. El medidor de ejecución guarda el tiempo transcurrido y tus últimas siete ejecuciones, y la Consola lista cada print con su tiempo dentro de la ejecución.',
        },
        {
          image: '/screenshots/tour/command-palette-es.png',
          alt: 'Paleta de comandos filtrada con la consulta sql, mostrando el workspace SQL, la herramienta de escape y el formateador SQL',
          title: 'Una paleta para comandos, plantillas y utilidades',
          body: 'Cmd+Shift+P abre con tus tres pestañas y archivos más recientes, cada uno con la respuesta que dejó su última ejecución: 1.24 s, 12 filas, 200 OK. Escribe para buscar comandos, snippets, plantillas y cada utilidad; Cmd+; trae de vuelta los comandos que ejecutaste hace poco.',
        },
        {
          image: '/screenshots/tour/utilities-es.png',
          alt: 'Workspace de utilidades developer con el formateador JSON activo: panel de entrada, controles de formato y vista de árbol',
          title: 'Las 31 utilidades viven junto a tu código',
          body: 'Formateador JSON con vista de árbol, depurador JWT, datos de prueba, generadores de hash y UUID — más los Pipelines de utilidades que las encadenan en workflows de un click. Cada una corre local en la misma ventana, así las tareas rápidas dejan de costarte una pestaña del navegador.',
        },
        {
          image: '/screenshots/tour/sql-workspace-es.png',
          alt: 'Workspace SQL con una tabla orders importada en el explorador, una query formateada de ingresos por ciudad y su tabla de resultados con barras en cada celda bajo el editor',
          title: 'Un workspace SQL completo sobre DuckDB',
          body: 'Suelta un CSV, JSON o Parquet y se convierte en una tabla consultable sobre el motor DuckDB incluido — con grid de resultados, formateo de queries con una tecla y perfil por columna. Tu Run Ledger local también se consulta desde aquí.',
        },
        {
          image: '/screenshots/tour/http-workspace-es.png',
          alt: 'Workspace HTTP mostrando una request GET con query params y una respuesta JSON 200 OK como árbol plegable',
          title: 'Un cliente HTTP sin el impuesto de la pestaña del navegador',
          body: 'Requests, query params, auth, environments y captura de respuestas viven en un solo tab de workspace. Envía y luego pliega, busca y captura valores del body JSON, con status, timing y tamaño ahí donde codeas. En desktop, Timing separa cada request en DNS, conexión, TLS, espera y descarga; sin conexión, Enviar espera: las lecturas salen solas cuando vuelve la red y las escrituras esperan a Enviar ahora.',
        },
        {
          image: '/screenshots/tour/settings-privacy-es.png',
          alt: 'Página de privacidad en Settings: chips de sección para Run Ledger, Datos locales, Red, Actividad reciente y Redacción, analítica anónima apagada, la lista de headers HTTP sensibles y Run Ledger apagado',
          title: 'La privacidad es una página de Settings, no una promesa',
          body: 'La telemetría viene apagada y se queda así hasta que tú la actives. El Run Ledger guarda solo local, los headers sensibles se redactan por nombre y la vista previa de redacción muestra exactamente qué saldría de tu máquina — nada.',
        },
      ],
    },
    ai: {
      eyebrow: 'Asistencia con IA · Pro',
      title: 'IA que nunca envía tu código sin permiso.',
      lede: 'Opt-in, con tu propia clave y local-first. Apúntala a un modelo local (Ollama, LM Studio) y tu código nunca sale de la máquina — o usa cualquier endpoint compatible con OpenAI. Lingua no incluye ninguna clave por defecto ni hace llamadas en segundo plano; cada solicitud te muestra antes el contenido exacto.',
      shot: {
        image: '/screenshots/tour/ai-explain-es.png',
        alt: 'Panel de explicar junto a un run de JavaScript fallido: la respuesta explica la lectura de una propiedad sobre null, propone un fix con guard en un bloque de código y ofrece Aplicar y re-ejecutar',
        caption:
          'El panel se abre junto a tu código y muestra el payload exacto antes de enviar nada. Aplicar y re-ejecutar parchea el fix detrás de un diff que tú apruebas. La respuesta aquí es de ejemplo.',
      },
      cards: [
        {
          icon: 'wand-sparkles',
          title: 'Explica este error',
          body: 'Cuando algo falla — una celda de notebook, la consola, una consulta SQL, una petición HTTP — un clic explica qué salió mal y transmite un fix, sabiendo dónde corrió tu código. Haz preguntas de seguimiento en el mismo hilo.',
        },
        {
          icon: 'refresh-cw',
          title: 'Aplicar y re-ejecutar',
          body: 'Cuando la respuesta propone un fix, lo aplicas detrás de una vista de diff completa — reemplazar tu código nunca pasa a ciegas — y Lingua lo vuelve a ejecutar. Error → explicar → aplicar → verde.',
        },
        {
          icon: 'database',
          title: 'Pídele SQL a la IA',
          body: 'Describe una consulta en lenguaje natural y obtén SQL de DuckDB. Solo se envía el esquema en vivo — nunca tus filas — y revisas la consulta antes de ejecutarla.',
        },
        {
          icon: 'lock',
          title: 'Local-first y privado',
          body: 'Un modelo local significa que el código nunca sale de tu dispositivo. Los secretos evidentes se ocultan antes de la vista previa, y la clave se queda en tu dispositivo — nunca en exportaciones, cápsulas, enlaces para compartir ni telemetría.',
        },
      ],
    },
    languageMatrix: {
      eyebrow: 'Matriz de lenguajes',
      title: 'Soporte honesto para 12 lenguajes.',
      lede: 'Seis lenguajes se ejecutan hoy. Seis más sirven para abrir, leer y flujos cercanos al lint, pero todavía no son ejecutables.',
      columns: {
        language: 'Lenguaje',
        status: 'Estado',
        runtime: 'Runtime',
        tier: 'Acceso',
      },
      runnable: 'Ejecutable',
      viewOnly: 'Solo vista',
      statuses: {
        runnable: 'ejecutable',
        viewOnly: 'solo vista',
      },
      access: {
        free: 'Free',
        pro: 'Pro',
        allTiers: 'Todos los tiers',
      },
      notes: {
        js: 'Runtime en Worker',
        ts: 'esbuild-wasm → Worker',
        py: 'Pyodide v0.29.5 incluido',
        ruby: 'Ruby WASM o Ruby del sistema',
        go: 'Toolchain local de Go',
        rust: 'Toolchain local de Rust',
        monaco: 'Vista de sintaxis Monaco',
      },
      aria: 'Soporte de lenguajes de Lingua',
    },
    utilities: {
      eyebrow: 'Utilidades developer',
      title: '31 paneles integrados.',
      lede: 'Las pestañas del navegador que suelen rodear a un runner — formateador JSON, regex, JWT, diff, hash, cron, color y más — ya viven dentro de Lingua.',
      aria: 'Utilidades developer integradas',
    },
    pricingTeaser: {
      eyebrow: 'Precios',
      title: 'Cuatro tiers, sin el protocolo de una página de precios.',
      lede: 'En el home solo importa la forma: Free es útil, Mensual desbloquea runners pesados, Pro es el tier de pago único y Team funciona por asientos.',
      tiers: [
        {
          name: 'Free',
          price: '$0',
          tag: 'Por defecto',
          desc: 'Tres pestañas, cinco snippets, JS / TS / Python / Ruby, utilidades de una sola acción. Sin licencia.',
        },
        {
          name: 'Mensual',
          price: '$5 / mes',
          tag: 'Suscripción',
          desc: 'Pestañas y snippets ilimitados, Go y Rust, notebooks, IA local y workflows/historial guardados.',
        },
        {
          name: 'Pro',
          ...proCopy.teaser,
        },
        {
          name: 'Team',
          price: '$7 / asiento / mes',
          tag: 'Por asiento',
          desc: teamCopy.teaserDesc,
        },
      ],
    },
    privacyCallout: {
      title: 'Telemetría desactivada por defecto. Las acciones de red son explícitas.',
      bodyStart:
        'La telemetría excluye código y rutas de proyecto. Las solicitudes HTTP y la IA remota envían a sus endpoints los payloads que eliges; revísalos antes de enviarlos. Lee la',
      link: 'página de privacidad',
      bodyEnd: 'para ver qué contiene la telemetría.',
    },
    finalCta: {
      title: 'Lánzale tu próximo script de 10 líneas.',
      body: 'Una instalación. Seis lenguajes. Ningún proyecto que crear.',
    },
  },
  pricing: {
    title: 'Precios — Lingua',
    description:
      `Free, Mensual a $5/mes, ${proCopy.seoPro} y Team a $7/asiento/mes. Licencias verificadas offline. Acceso de pago gratis para estudiantes y docentes verificados.`,
    eyebrow: 'Precios',
    heading: 'Cuatro tiers. Paga solo por lo que necesitas.',
    lede: `Mensual es una suscripción de $5/mes. ${proCopy.ledePro} renueva solo si quieres releases posteriores. Team es una suscripción de $7/asiento/mes con una clave compartida de equipo y facturación. Free cubre scratchpads de hasta tres pestañas para siempre. Las licencias se verifican offline.`,
    trialCallout: {
      text: '¿Primera vez? Prueba Pro gratis 14 días — sin tarjeta de crédito.',
      linkText: 'Cómo empezar →',
    },
    faqHeading: 'Preguntas frecuentes',
    footnoteStart: 'Lingua es source-available, no open source. Consulta la',
    footnoteLink: 'página de licencias',
    footnoteEnd: 'para ver el alcance exacto de lo que puedes hacer con el código.',
    table: {
      mostPopular: 'Más popular',
      regularPriceLabel: 'Precio regular',
      disabled: 'Checkout próximamente',
      disabledTitle:
        'La URL de checkout no está configurada — define PUBLIC_POLAR_CHECKOUT_* en Cloudflare Pages',
      educationTitle: 'Educación',
      education:
        'Pro gratis durante un año, renovable. Abre Lingua → Configuración → Cuenta → Licencia → Licencia educativa, ingresa tu email académico (cualquier dominio .edu más .ac.uk, .edu.mx, .edu.au, .edu.ca, .edu.br y .ac.in) y confirma con el magic link que te enviamos. El token llega por email y se pega solo en la app.',
      tiers: [
        {
          id: 'free',
          name: 'Free',
          price: '$0',
          cadence: 'para siempre',
          bestFor: 'Probar Lingua y usar scratchpads simples',
          features: [
            '3 pestañas abiertas a la vez',
            'Hasta 5 snippets guardados',
            '3 conexiones de base de datos guardadas (escritorio)',
            'Runners de JavaScript, TypeScript, Python y Ruby',
            'Todas las utilidades de una sola acción',
            'Editor Monaco + resaltado de sintaxis',
            'Editor de atajos de teclado',
            'Línea de tiempo de ejecución, últimos 20 pasos',
          ],
          cta: 'Descargar Lingua',
        },
        {
          id: 'pro',
          name: 'Mensual',
          price: '$5',
          cadence: '/ mes',
          bestFor: 'Developers con trabajo multi-lenguaje real',
          features: [
            'Todo lo de Free',
            'Pestañas, snippets y conexiones de base de datos guardadas ilimitados',
            'Runners de Go y Rust',
            'Notebooks de JavaScript, TypeScript, Python y SQL',
            'IA local-first con tu propio endpoint y clave',
            'Comparar ejecuciones, línea de tiempo completa y workflows de utilidades',
            'Cada actualización mientras estés suscrito',
          ],
          cta: 'Comprar Mensual',
        },
        {
          id: 'pro_lifetime',
          name: 'Pro',
          ...proCopy.table,
          cadence: 'una vez',
          bestFor: 'Licencia perpetua + 12 meses de actualizaciones incluidos',
          features: [
            'Todo lo de Mensual',
            'Licencia perpetua — tu acceso de pago nunca caduca',
            '12 meses de actualizaciones incluidos',
            'Renovación opcional para actualizaciones posteriores',
            'Soporte prioritario por email durante la ventana de actualizaciones',
          ],
          cta: 'Comprar Pro',
        },
        {
          id: 'team',
          name: 'Team',
          price: '$7',
          cadence: '/ asiento / mes',
          bestFor: 'Suscripción mensual para equipos y agencias',
          features: teamCopy.tableFeatures,
          cta: 'Comprar Team',
        },
      ],
    },
    faq: [
      {
        q: '¿Cuál es la política de reembolso?',
        a: 'Todos los tiers pagos tienen reembolso durante los primeros 14 días desde la compra inicial, sin preguntas. Escribe a <a href="mailto:hello@linguacode.dev">hello@linguacode.dev</a> con tu número de orden. Mensual y Team también pueden cancelarse en cualquier momento para detener la próxima renovación.',
      },
      {
        q: '¿Lingua funciona offline?',
        a: 'En escritorio, la edición y los runtimes incluidos de JS, TS, Python y Ruby funcionan offline; Go y Rust necesitan toolchains locales instaladas. Las licencias se verifican offline. La <a href="https://app.linguacode.dev">app web</a> necesita una primera carga con red; su service worker puede reutilizar recursos en caché, pero un recurso no almacenado o una nueva versión puede requerir conexión. Las solicitudes HTTP, la IA remota, el registro de prueba y otros servicios en línea necesitan red en ambas ediciones.',
      },
      {
        q: '¿El servidor MCP local o la CLI pueden ejecutar mi código?',
        a: 'El MCP local de escritorio expone herramientas acotadas de solo lectura del proyecto después de autorizar una raíz; nunca ejecuta código. La CLI independiente puede validar una cápsula sin ejecutarla. Sus comandos explícitos de replay y run sí ejecutan código confiable con tus permisos del sistema operativo. Consulta la <a href="/es/cli/ai-agents">guía de integración con agentes</a>.',
      },
      {
        q: '¿Puedo probar Pro antes de pagar?',
        a: 'Sí: 14 días, sin tarjeta de crédito. Abre Lingua, ve a <em>Configuración → Cuenta → Licencia → Prueba Lingua Pro gratis 14 días</em>, ingresa tu email y haz clic en <em>Iniciar prueba gratis</em>. El token se activa automáticamente, sin pegado manual. Un trial por email y por dispositivo.',
      },
      {
        q: '¿Cómo funciona el programa educativo?',
        a: 'Estudiantes y docentes verificados reciben Pro gratis durante un año, renovable. Abre Lingua → <em>Configuración → Cuenta → Licencia → Licencia educativa</em>, ingresa tu email académico (cualquier dominio <code>.edu</code> más <code>.ac.uk</code>, <code>.edu.mx</code>, <code>.edu.au</code>, <code>.edu.ca</code>, <code>.edu.br</code> y <code>.ac.in</code>) y confirma con el magic link que te enviamos. El token llega por email y se pega solo en la app.',
      },
      {
        q: '¿Puedo mover mi licencia entre máquinas?',
        a: 'Sí. Una licencia Pro se vincula a un conjunto pequeño de dispositivos (actualmente tres). Cuando compres una máquina nueva, desactiva la anterior desde Configuración → Cuenta → Licencia; el servidor de licencias libera el cupo de inmediato. La firma se verifica offline, así que el arranque nunca espera al servidor.',
      },
      {
        q: '¿Qué pasa cuando terminan las actualizaciones del pago único Pro?',
        a: 'Las funciones de pago siguen desbloqueadas para siempre. La compra única de Pro incluye 12 meses de nuevas releases; renovar es opcional si quieres mantener vigente tu elegibilidad para actualizaciones posteriores. Tu token firmado sigue funcionando offline.',
      },
    ],
  },
  docs: {
    label: 'Docs',
    navLabel: 'Navegación de docs',
    navToggle: 'Explorar documentación',
    titleSuffix: 'docs de Lingua',
    onThisPage: 'En esta página',
    prevPage: 'Anterior',
    nextPage: 'Siguiente',
    cliCallout: '¿Buscas automatización por terminal y Run Capsules?',
    cliCalloutLink: 'Ver docs del CLI',
    groups: {
      start: 'Primeros pasos',
      workspaces: 'Workspaces',
      guide: 'Guías',
      reference: 'Referencia',
    },
    search: {
      label: 'Buscar en la documentación',
      placeholder: 'Busca guías, atajos, SQL, HTTP…',
      hint: 'Presiona / para buscar',
      noResults: 'No encontramos documentación relacionada.',
      clear: 'Limpiar búsqueda',
      results: 'Resultados de búsqueda',
    },
    copy: {
      label: 'Copiar',
      success: 'Copiado',
      error: 'No se pudo copiar',
    },
    comingSoon: [] as Array<{ id: string; title: string }>,
  },
  cli: {
    label: 'CLI de Lingua',
    titleSuffix: 'docs del CLI de Lingua',
    navLabel: 'Documentación del CLI',
    navToggle: 'Explorar guías del CLI',
    onThisPage: 'En esta página',
    search: {
      label: 'Buscar en la documentación del CLI',
      placeholder: 'Busca comandos, opciones y ejemplos…',
      hint: 'Presiona / para buscar',
      noResults: 'No encontramos documentación relacionada.',
      clear: 'Limpiar búsqueda',
      results: 'Resultados de búsqueda',
    },
    copy: {
      label: 'Copiar',
      success: 'Copiado',
      error: 'No se pudo copiar',
    },
    groups: {
      start: 'Primeros pasos',
      guides: 'Guías prácticas',
      automation: 'Automatización',
      reference: 'Referencia',
    },
    releaseNote:
      'Instala el CLI con Homebrew en macOS, usa @linguacode/cli mediante npm o npx, o compílalo desde el código fuente. Fija una versión para automatización.',
  },
  seo: {
    download: 'Descargar Lingua',
    pricing: 'Ver precios',
    offerDescription: 'Tier Free con upgrades pagos a Mensual / Pro / Team',
  },
  legal: {
    label: 'Legal',
    lastUpdated: 'Última actualización',
    englishAuthority:
      'Esta traducción se ofrece como referencia. La versión en inglés es la versión autoritativa para términos legales y de licencia.',
  },
  releases: {
    title: 'Descargas — Lingua',
    description: (version: string, date: string) =>
      `Última release estable de Lingua: v${version}, publicada el ${date}. Descargas para macOS, Windows y Linux con SHA256SUMS.txt.`,
    eyebrow: 'Descargas',
    stableBadge: 'Última estable',
    stablePublished: 'Canal estable · publicada el',
    whatsNew: (version: string) => `Lo más destacado en v${version}`,
    whatsNewLede: 'Capacidades clave y correcciones de esta versión, extraídas de CHANGELOG.md.',
    fullChangelog: 'Changelog completo',
    allChanges: (version: string, count: number) => `Ver los ${count} cambios de v${version}`,
    githubRelease: 'Ver en GitHub',
    olderTitle: 'Versiones anteriores',
    olderLede: 'Releases estables previas con resumen de cambios y enlace directo al changelog.',
    older: (count: number) => `Releases anteriores (${count})`,
    browseAllChangelog: (count: number) => `Explorar las ${count} releases en el changelog`,
    viewInChangelog: (version: string) => `Notas de v${version}`,
    zeroReleasesError:
      'El manifest de releases vino vacío — no se publica una página de descargas vacía.',
    dates: {
      locale: 'es-CO',
      long: { year: 'numeric', month: 'long', day: 'numeric' } as Intl.DateTimeFormatOptions,
      short: { year: 'numeric', month: 'short', day: 'numeric' } as Intl.DateTimeFormatOptions,
    },
    categories: {
      added: 'Nuevo',
      changed: 'Cambios',
      fixed: 'Correcciones',
      security: 'Seguridad',
      performance: 'Rendimiento',
      highlights: 'Destacado',
      other: 'Otros',
    },
    downloadMatrix: {
      detectedBadge: 'Tu sistema',
      products: {
        desktop: {
          title: 'Aplicación de escritorio',
          description: 'Elige esta opción para el editor gráfico y la consola. La ejecución nativa también necesita el runtime de tu lenguaje.',
        },
        cli: {
          title: 'Herramienta de terminal (CLI)',
          description: 'Para comandos de terminal, sin editor gráfico. Ejecutar código requiere el runtime del lenguaje, incluido Node.js 26 para JavaScript y TypeScript.',
        },
        other: { title: 'Otras descargas', description: 'Revisa el nombre del archivo y las notas de la versión antes de elegir.' },
      },
      trustTitle: 'Verificación y trazabilidad',
      sbomLabel: 'SBOM (CycloneDX)',
      licensesLabel: 'Licencias de terceros',
      verifySummary: 'Verificar descarga',
      downloadAlongside: 'Descarga',
      thenRun: 'junto al instalador y ejecuta:',
      verifyNote:
        'macOS y Linux incluyen shasum. En Windows usa certutil -hashfile <file> SHA256 y compara el resultado con el listado.',
      checksumsLabel: 'Archivo de checksums',
      comingSoon: 'Próximamente',
      copy: {
        label: 'Copiar',
        success: 'Copiado',
        error: 'No se pudo copiar',
      },
      arch: {
        arm64: 'Apple Silicon / arm64',
        x64: 'Intel / x64',
        universal: 'Universal',
      },
      platformNotes: {
        windows:
          'Todavía no está firmado, así que Windows muestra la pantalla "Windows protegió tu PC" la primera vez. Elige Más información y luego Ejecutar de todas formas. El checksum de abajo es como verificas que el archivo es el que publicamos.',
      },
    },
  },
  changelog: {
    title: 'Roadmap y changelog — Lingua',
    description:
      'Dirección de producto, inversiones activas e historial de releases estables de Lingua.',
    eyebrow: 'Roadmap y changelog',
    heading: 'Planeado. En progreso. Publicado.',
    ledeBefore: 'Una vista curada de hacia dónde va Lingua y qué está mejorando ahora.',
    ledeAfter: 'El historial publicado se genera desde CHANGELOG.md en cada build.',
    planned: 'Planeado',
    inProgress: 'En progreso',
    brewing: 'En preparación',
    shipped: 'Publicado',
    latestBadge: 'Última',
    downloadVersion: (version: string) => `Descargar v${version}`,
    controls: {
      searchLabel: 'Filtrar changelog',
      searchPlaceholder: 'Busca funciones, correcciones, SQL, terminal, Go…',
      clearSearch: 'Limpiar',
      allCategories: 'Todo',
      expandAll: 'Expandir todas las versiones',
      collapseAll: 'Contraer versiones anteriores',
      showingAll: (releases: number) => `${releases} releases estables`,
      showingFiltered: (releases: number, items: number) =>
        `${releases} ${releases === 1 ? 'release coincidente' : 'releases coincidentes'} · ${items} ${items === 1 ? 'cambio' : 'cambios'}`,
      noMatchesTitle: 'No hay cambios que coincidan',
      noMatchesBody: 'Prueba con otra palabra clave o limpia el filtro de categoría.',
      resetFilters: 'Restablecer filtros',
      showMoreItems: (count: number, section: string) => `Ver ${count} más en ${section}`,
      versionIndexTitle: 'Versiones',
      categories: {
        added: 'Nuevo',
        changed: 'Cambios',
        fixed: 'Correcciones',
        security: 'Seguridad',
        performance: 'Rendimiento',
        highlights: 'Destacado',
        other: 'Otros',
      },
    },
    stats: {
      planned: 'planeados',
      inProgress: 'en progreso',
      stableReleases: 'releases estables',
    },
    aria: {
      roadmapTotals: 'Totales del roadmap',
      jumpToSection: 'Saltar a sección',
      breakingChange: 'Cambio incompatible',
    },
    phase1: {
      eyebrow: 'Dirección',
      title: 'Planeado',
      lede: 'Áreas de producto que queremos explorar cuando las bases actuales estén listas.',
    },
    phase2: {
      eyebrow: 'En construcción',
      title: 'En progreso',
      lede: 'Capacidades útiles hoy, con un siguiente nivel de completitud claramente definido.',
    },
    phaseBrewing: {
      eyebrow: 'En preparación',
      titlePrefix: 'Desde',
      lede: 'Commits visibles para usuarios que están en main pero aún no se empaquetan en una release estable. Leído directamente desde git log, sin edición de marketing.',
      hidden: (count: number) =>
        `Además hay ${count} commits de infraestructura / docs / tests ocultos en esta vista. Revisa el log completo en`,
      github: 'GitHub',
    },
    phase3: {
      eyebrow: 'Historial',
      title: 'Publicado',
      lede: 'Releases estables en el canal público. Leído desde CHANGELOG.md en cada build; nunca escrito a mano.',
    },
    dateLocale: 'es',
    months: [
      'enero',
      'febrero',
      'marzo',
      'abril',
      'mayo',
      'junio',
      'julio',
      'agosto',
      'septiembre',
      'octubre',
      'noviembre',
      'diciembre',
    ],
  },
  press: {
    title: 'Kit de prensa — Lingua',
    description:
      'Descripciones, bio del fundador, resumen de precios y ZIP del press kit. Para periodistas y partners que escriben sobre Lingua.',
    eyebrow: 'Prensa',
    heading: 'Kit de prensa',
    lede: 'Todo lo necesario para escribir sobre Lingua con precisión: textos en tres extensiones, bio del fundador, contexto de precios y contacto. El ZIP incluye el kit editorial y los archivos del logo.',
    downloadZip: 'Descargar press kit (ZIP)',
    contact: 'Contacto de prensa',
    contactMetaStart: 'Contacto de prensa —',
    contactMetaEnd:
      'Para acceso embargado antes de una release, por favor avisa con al menos 72 horas.',
    sections: [
      {
        title: 'Sobre Lingua — 25 palabras',
        body: 'Lingua es un runner desktop multi-lenguaje: JavaScript, TypeScript, Python, Ruby, Go y Rust en una app offline-first con Monaco.',
      },
      {
        title: 'Sobre Lingua — 50 palabras',
        body: 'Lingua es un runner desktop comercial para developers que trabajan con varios lenguajes en un mismo día. JavaScript, TypeScript, Python, Ruby, Go y Rust corren en una app offline-first con Monaco Editor, utilidades developer integradas, snippets y templates. Es source-available y los tiers pagos se desbloquean con licencias verificadas offline.',
      },
      {
        title: 'Sobre Lingua — 150 palabras',
        body: 'Lingua es un runner desktop comercial y multi-lenguaje. JavaScript, TypeScript, Python, Ruby, Go y Rust son ciudadanos de primera clase, cada uno con su runner, templates y panel de resultados inline, dentro de la misma app offline-first con Monaco. Las utilidades developer (formateador JSON, tester regex, Base64, UUID, hash, conversor de timestamps, decodificador JWT, conversor de color y diff viewer) vienen integradas, así que reemplaza varias pestañas de navegador alrededor del runner. Snippets, indexación de proyecto, quick-open, búsqueda de proyecto y atajos personalizables mantienen el flujo rápido. Los tiers pagos (Mensual, Pro de pago único y Team por asiento) se desbloquean con una licencia firmada y verificada offline; el arranque nunca espera a un servidor. El acceso educativo es gratis para estudiantes y docentes verificados. El repositorio es source-available para evaluación y revisión bajo FSL-1.1-MIT.',
      },
      {
        title: 'Bio del fundador — 40 palabras',
        body: 'Soy Johnny Young, el desarrollador independiente detrás de Lingua. Construí la app después de muchas tardes alternando entre tabs para snippets de Go, TypeScript, Python y Rust. Lingua los reúne en una app desktop con Monaco.',
      },
      {
        title: 'Bio del fundador — 100 palabras',
        body: 'Soy Johnny Young, el desarrollador independiente detrás de Lingua. Empecé a construir tooling multi-lenguaje porque quería una app desktop capaz de ejecutar un snippet de Go, una función de Python, una prueba de TypeScript y un benchmark de Rust sin abrir cinco playgrounds web distintos. Lingua es el resultado: un runner con Monaco que trata cada lenguaje como ciudadano de primera clase, incluye utilidades developer y se mantiene offline-first para funcionar incluso en un avión. Lo publico como producto comercial source-available: los tiers pagos se desbloquean con licencias verificadas offline y el acceso educativo es gratuito.',
      },
    ],
    pricing: {
      title: 'Precios',
      bodyStart:
        `Cuatro tiers: Free, Mensual a $5/mes, ${proCopy.pressPro} y Team a $7/asiento/mes. Education es gratis para estudiantes y docentes verificados. Consulta la`,
      link: 'página completa de precios',
      bodyEnd: 'para ver qué desbloquea cada tier.',
    },
    constraints: {
      title: 'Límites honestos',
      intro: 'Puntos que conviene mencionar en publicaciones, por precisión con los lectores:',
      items: [
        'Lingua es source-available, no open source. No lo describas como MIT, Apache o GPL.',
        'La firma de la licencia se verifica offline. Con una licencia aplicada, la app de escritorio actualiza su estado con el servidor de licencias en segundo plano al iniciar; esa consulta nunca bloquea el arranque y, si el servidor no responde, se usa la licencia verificada localmente.',
        'Seis lenguajes se ejecutan hoy. Seis más están registrados pero todavía no se publican como ejecutables.',
        'La app desktop funciona completamente offline. La versión web necesita red para la primera carga.',
      ],
    },
    assets: {
      title: 'Assets de marca',
      usage:
        'Siempre en minúscula e itálica, con el punto en pulso #00BFDF. Úsalo sobre Ink o blanco, o la versión de un color sobre pulso, con media altura x de espacio libre en cada lado.',
      files: {
        'wordmark.svg': 'Wordmark para fondos claros (SVG)',
        'wordmark-inverse.svg': 'Wordmark para fondos Ink (SVG)',
        'wordmark-mono.svg': 'Wordmark de un color (SVG)',
        'mark-mono.svg': 'Marca de un color (SVG)',
        'icon.png': 'Ícono de la app, 1024 px (PNG)',
      },
    },
  },
} as const;
