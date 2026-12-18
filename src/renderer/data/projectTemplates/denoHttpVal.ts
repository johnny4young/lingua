// SPDX-License-Identifier: MIT
/**
 * Deno HTTP val — 4 files. Mirrors a Val Town HTTP val running locally on
 * Deno (`Deno.serve`) with a `/health` endpoint and a JSON greeting route, a
 * `deno.jsonc` task runner with least-privilege permissions, a `.gitignore`
 * keeping `.env` secrets out of git, and a concise README.
 */

import type { ProjectTemplateV1 } from '../../../shared/projectTemplate';

export const denoHttpValTemplate: ProjectTemplateV1 = {
  schemaVersion: 1,
  id: 'deno-http-val',
  labelKey: 'emptyState.projectTemplates.denoHttpVal.label',
  descriptionKey: 'emptyState.projectTemplates.denoHttpVal.description',
  language: 'typescript',
  entryFile: 'src/main.ts',
  files: [
    {
      relPath: 'src/main.ts',
      content: `// SPDX-License-Identifier: MIT
export function handleRequest(req: Request): Response {
  const url = new URL(req.url);

  if (url.pathname === '/health') {
    return Response.json({ status: 'ok', runtime: 'deno' });
  }

  const name = url.searchParams.get('name') ?? 'Lingua';
  return Response.json({
    message: \`Hello, \${name}, from a local HTTP val!\`,
    path: url.pathname,
  });
}

function resolvePort(raw: string | undefined): number {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : 8000;
}

if (import.meta.main) {
  const port = resolvePort(Deno.env.get('PORT'));
  Deno.serve({ hostname: '127.0.0.1', port }, handleRequest);
}
`,
    },
    {
      relPath: 'deno.jsonc',
      content: `// SPDX-License-Identifier: MIT
{
  "tasks": {
    "start": "deno run --allow-net=127.0.0.1 --allow-env=PORT src/main.ts"
  }
}
`,
    },
    {
      relPath: '.gitignore',
      content: `# SPDX-License-Identifier: MIT
.env
.env.local
*.log
`,
    },
    {
      relPath: 'README.md',
      content: `<!-- SPDX-License-Identifier: MIT -->
# Deno HTTP val

Local HTTP val scaffolded by Lingua using \`Deno.serve\`.

## Run

\`\`\`
deno task start
\`\`\`

Then visit \`http://127.0.0.1:8000/health\` or \`http://127.0.0.1:8000/?name=Lingua\`.
`,
    },
  ],
  runCommand: 'deno task start',
  license: 'MIT',
};
