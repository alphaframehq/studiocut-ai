// Native contract tests run directly against the actual TypeScript source.
// Node 24 strips erasable types itself; this scoped ESM resolver supplies
// the extensionless .ts resolution used by the frontend bundler. It follows
// transitive imports (including new modules), preserves source semantics,
// needs no npm install, and leaves no temporary module copies to clean up.
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const sourceRoot = new URL('../../src/', import.meta.url);

export async function withParityModules(run) {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(sourceRoot.href)
          && (specifier.startsWith('./') || specifier.startsWith('../'))
          && !posix.extname(specifier)) {
        const candidate = new URL(`${specifier}.ts`, context.parentURL);
        if (candidate.href.startsWith(sourceRoot.href) && existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    return await run(name => import(new URL(`${name}.ts`, sourceRoot)));
  } finally {
    hooks.deregister();
  }
}
