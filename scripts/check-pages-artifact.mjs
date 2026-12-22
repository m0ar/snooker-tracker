import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const EXPECTED_INCLUDE = ['/*'];
const EXPECTED_EXCLUDE = ['/_app/version.json', '/_app/immutable/*', '/favicon.png'];
const APP_PATTERN = '/_app/*';
const IMMUTABLE_PATTERN = '/_app/immutable/*';
const FAVICON_PATTERN = '/favicon.png';
const EXPECTED_HEADER_PATTERNS = [APP_PATTERN, IMMUTABLE_PATTERN, FAVICON_PATTERN];

const expectedPolicies = new Map([
  ['x-content-type-options', 'nosniff'],
  ['referrer-policy', 'strict-origin-when-cross-origin'],
  ['permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()'],
  [
    'content-security-policy',
    "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'",
  ],
  ['strict-transport-security', 'max-age=31536000; includeSubDomains'],
]);

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  throw new Error(`Invalid Cloudflare Pages artifact: ${message}`);
}

/**
 * Parse the subset of Cloudflare Pages' `_headers` grammar emitted by the adapter. Header names are
 * case-insensitive, and removal directives are retained rather than mistaken for ordinary headers.
 *
 * @param {string} source
 */
function parseHeaderBlocks(source) {
  /** @type {{ pattern: string, directives: ({ kind: 'set', name: string, value: string } | { kind: 'remove', name: string })[] }[]} */
  const blocks = [];
  /** @type {(typeof blocks)[number] | undefined} */
  let currentBlock;

  for (const [index, line] of source.split(/\r?\n/).entries()) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    if (!/^\s/.test(line)) {
      if (!trimmed.startsWith('/')) fail(`invalid header route on line ${index + 1}`);
      currentBlock = { pattern: trimmed, directives: [] };
      blocks.push(currentBlock);
      continue;
    }

    if (!currentBlock) fail(`header directive without a route on line ${index + 1}`);

    const removal = /^!\s*([!#$%&'*+\-.^_`|~0-9A-Za-z]+)\s*$/.exec(trimmed);
    if (removal) {
      currentBlock.directives.push({ kind: 'remove', name: removal[1].toLowerCase() });
      continue;
    }

    const setting = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+)\s*:\s*(.*)$/.exec(trimmed);
    if (setting) {
      currentBlock.directives.push({
        kind: 'set',
        name: setting[1].toLowerCase(),
        value: setting[2],
      });
      continue;
    }

    fail(`invalid header directive on line ${index + 1}`);
  }

  return blocks;
}

/** @param {ReturnType<typeof parseHeaderBlocks>} blocks */
function requireExactHeaderPatterns(blocks) {
  const patterns = blocks.map((block) => block.pattern);
  const counts = new Map();
  for (const pattern of patterns) counts.set(pattern, (counts.get(pattern) ?? 0) + 1);

  const missing = EXPECTED_HEADER_PATTERNS.filter((pattern) => !counts.has(pattern));
  const unexpected = [
    ...new Set(patterns.filter((pattern) => !EXPECTED_HEADER_PATTERNS.includes(pattern))),
  ];
  const duplicates = [...counts.entries()]
    .filter(([, count]) => count !== 1)
    .map(([pattern]) => pattern);

  if (
    missing.length ||
    unexpected.length ||
    duplicates.length ||
    patterns.length !== EXPECTED_HEADER_PATTERNS.length
  ) {
    const details = [
      missing.length
        ? `missing ${missing.map((pattern) => JSON.stringify(pattern)).join(', ')}`
        : '',
      unexpected.length
        ? `unexpected ${unexpected.map((pattern) => JSON.stringify(pattern)).join(', ')}`
        : '',
      duplicates.length
        ? `duplicate ${duplicates.map((pattern) => JSON.stringify(pattern)).join(', ')}`
        : '',
    ].filter(Boolean);
    fail(
      `_headers route patterns must be exactly ${JSON.stringify(EXPECTED_HEADER_PATTERNS)} once each ` +
        `(${details.join('; ')})`,
    );
  }
}

/**
 * @param {ReturnType<typeof parseHeaderBlocks>} blocks
 * @param {string} pattern
 */
function oneBlockFor(blocks, pattern) {
  const block = blocks.find((candidate) => candidate.pattern === pattern);
  if (!block) fail(`missing ${pattern} header route`);
  return block;
}

/**
 * @param {ReturnType<typeof parseHeaderBlocks>[number]} block
 * @param {string} name
 */
function directivesFor(block, name) {
  return block.directives.filter((directive) => directive.name === name);
}

/**
 * @param {ReturnType<typeof parseHeaderBlocks>[number]} block
 * @param {string} name
 * @param {string} expectedValue
 */
function requireSingleSetting(block, name, expectedValue) {
  const directives = directivesFor(block, name);
  if (
    directives.length !== 1 ||
    directives[0].kind !== 'set' ||
    directives[0].value !== expectedValue
  ) {
    fail(`${block.pattern} must set ${name} exactly once to ${JSON.stringify(expectedValue)}`);
  }
}

/**
 * Cloudflare Pages combines every matching `_headers` block. The broad app block therefore supplies
 * security headers to immutable assets, while the more specific adapter block removes its inherited
 * no-cache value before installing the immutable value.
 *
 * @param {ReturnType<typeof parseHeaderBlocks>} blocks
 */
function validateHeaders(blocks) {
  requireExactHeaderPatterns(blocks);

  const app = oneBlockFor(blocks, APP_PATTERN);
  const immutable = oneBlockFor(blocks, IMMUTABLE_PATTERN);
  const favicon = oneBlockFor(blocks, FAVICON_PATTERN);

  requireSingleSetting(app, 'x-robots-tag', 'noindex');
  requireSingleSetting(app, 'cache-control', 'no-cache');

  for (const [name, expectedValue] of expectedPolicies) {
    requireSingleSetting(app, name, expectedValue);
    requireSingleSetting(favicon, name, expectedValue);

    // The immutable path also matches /_app/*. Let Pages merge these parent policies rather than
    // replacing or removing them in the generated immutable block.
    if (directivesFor(immutable, name).length !== 0) {
      fail(`${IMMUTABLE_PATTERN} must inherit ${name} unchanged from ${APP_PATTERN}`);
    }
  }

  const immutableCache = directivesFor(immutable, 'cache-control');
  if (
    immutableCache.length !== 2 ||
    immutableCache[0].kind !== 'remove' ||
    immutableCache[1].kind !== 'set' ||
    immutableCache[1].value !== 'public, immutable, max-age=31536000'
  ) {
    fail(
      `${IMMUTABLE_PATTERN} must remove inherited cache-control before setting ` +
        '"public, immutable, max-age=31536000"',
    );
  }
}

/**
 * @param {unknown} actual
 * @param {string[]} expected
 * @param {'include' | 'exclude'} field
 */
function requireExactRoutes(actual, expected, field) {
  if (!Array.isArray(actual) || actual.some((route) => typeof route !== 'string')) {
    fail(`_routes.json ${field} must be an array of strings`);
  }

  const actualRoutes = /** @type {string[]} */ (actual);
  const actualSet = new Set(actualRoutes);
  const missing = expected.filter((route) => !actualSet.has(route));
  const unexpected = actualRoutes.filter((route) => !expected.includes(route));
  const hasDuplicates = actualSet.size !== actualRoutes.length;

  if (
    missing.length ||
    unexpected.length ||
    hasDuplicates ||
    actualRoutes.length !== expected.length
  ) {
    const details = [
      missing.length ? `missing ${missing.map((route) => JSON.stringify(route)).join(', ')}` : '',
      unexpected.length
        ? `unexpected ${unexpected.map((route) => JSON.stringify(route)).join(', ')}`
        : '',
      hasDuplicates ? 'duplicate routes are not allowed' : '',
    ].filter(Boolean);
    fail(
      `_routes.json ${field} must contain exactly ${JSON.stringify(expected)} (${details.join('; ')})`,
    );
  }
}

/**
 * @param {string} headersSource
 * @param {string} routesSource
 */
function validateArtifact(headersSource, routesSource) {
  /** @type {unknown} */
  let routes;
  try {
    routes = JSON.parse(routesSource);
  } catch {
    fail('_routes.json must contain valid JSON');
  }

  if (!routes || typeof routes !== 'object' || Array.isArray(routes)) {
    fail('_routes.json must contain an object');
  }

  const routeConfig = /** @type {{ include?: unknown, exclude?: unknown }} */ (routes);
  requireExactRoutes(routeConfig.include, EXPECTED_INCLUDE, 'include');
  requireExactRoutes(routeConfig.exclude, EXPECTED_EXCLUDE, 'exclude');
  validateHeaders(parseHeaderBlocks(headersSource));
}

/** @param {ReturnType<typeof parseHeaderBlocks>} blocks */
function serializeHeaderBlocks(blocks) {
  return blocks
    .map((block) => {
      const directives = block.directives.map((directive) =>
        directive.kind === 'remove'
          ? `  ! ${directive.name}`
          : `  ${directive.name}: ${directive.value}`,
      );
      return [block.pattern, ...directives].join('\n');
    })
    .join('\n\n');
}

/**
 * @param {string} label
 * @param {() => void} probe
 * @param {RegExp} expectedMessage
 */
function requireProbeFailure(label, probe, expectedMessage) {
  try {
    probe();
  } catch (error) {
    if (error instanceof Error && expectedMessage.test(error.message)) return;
    throw new Error(`Self-test ${JSON.stringify(label)} failed for the wrong reason`, {
      cause: error,
    });
  }
  throw new Error(`Self-test ${JSON.stringify(label)} unexpectedly passed`);
}

/**
 * Run mutations against the real generated artifact. This both validates that artifact and proves
 * each high-value assertion fails closed rather than merely parsing its input.
 *
 * @param {string} headersSource
 * @param {string} routesSource
 */
function runSelfTest(headersSource, routesSource) {
  validateArtifact(headersSource, routesSource);
  const parsedRoutes = JSON.parse(routesSource);
  const parsedHeaders = parseHeaderBlocks(headersSource);

  requireProbeFailure(
    'extra dynamic exclusion',
    () =>
      validateArtifact(
        headersSource,
        JSON.stringify({ ...parsedRoutes, exclude: [...parsedRoutes.exclude, '/login'] }),
      ),
    /unexpected "\/login"/,
  );

  requireProbeFailure(
    'specific header override block',
    () =>
      validateArtifact(
        `${headersSource.trimEnd()}\n\n/_app/immutable/chunks/*\n  ! Content-Security-Policy\n`,
        routesSource,
      ),
    /unexpected "\/_app\/immutable\/chunks\/\*"/,
  );

  requireProbeFailure(
    'extra broad header block',
    () =>
      validateArtifact(
        `${headersSource.trimEnd()}\n\n/*\n  ! Content-Security-Policy\n`,
        routesSource,
      ),
    /unexpected "\/\*"/,
  );

  requireProbeFailure(
    'duplicate header pattern',
    () =>
      validateArtifact(
        `${headersSource.trimEnd()}\n\n/favicon.png\n  X-Content-Type-Options: nosniff\n`,
        routesSource,
      ),
    /duplicate "\/favicon\.png"/,
  );

  /**
   * @param {string} label
   * @param {(blocks: ReturnType<typeof parseHeaderBlocks>) => void} mutate
   * @param {RegExp} expectedMessage
   */
  const probeHeaders = (label, mutate, expectedMessage) => {
    const blocks = structuredClone(parsedHeaders);
    mutate(blocks);
    requireProbeFailure(
      label,
      () => validateArtifact(serializeHeaderBlocks(blocks), routesSource),
      expectedMessage,
    );
  };

  probeHeaders(
    'missing immutable block',
    (blocks) => {
      const index = blocks.findIndex((block) => block.pattern === IMMUTABLE_PATTERN);
      if (index === -1) throw new Error('Self-test fixture has no immutable block');
      blocks.splice(index, 1);
    },
    /missing "\/_app\/immutable\/\*"/,
  );

  probeHeaders(
    'missing immutable cache removal',
    (blocks) => {
      const block = blocks.find((candidate) => candidate.pattern === IMMUTABLE_PATTERN);
      if (!block) throw new Error('Self-test fixture has no immutable block');
      block.directives = block.directives.filter(
        (directive) => !(directive.name === 'cache-control' && directive.kind === 'remove'),
      );
    },
    /must remove inherited cache-control/,
  );

  probeHeaders(
    'missing app no-cache directive',
    (blocks) => {
      const block = blocks.find((candidate) => candidate.pattern === APP_PATTERN);
      if (!block) throw new Error('Self-test fixture has no app block');
      block.directives = block.directives.filter((directive) => directive.name !== 'cache-control');
    },
    /\/_app\/\* must set cache-control exactly once to "no-cache"/,
  );

  probeHeaders(
    'missing immutable cache setting',
    (blocks) => {
      const block = blocks.find((candidate) => candidate.pattern === IMMUTABLE_PATTERN);
      if (!block) throw new Error('Self-test fixture has no immutable block');
      block.directives = block.directives.filter(
        (directive) => !(directive.name === 'cache-control' && directive.kind === 'set'),
      );
    },
    /must remove inherited cache-control/,
  );
}

const selfTest = process.argv[2] === '--self-test';
const directoryArgument = process.argv[selfTest ? 3 : 2];
const artifactDirectory = resolve(directoryArgument ?? '.svelte-kit/cloudflare');
const [headersSource, routesSource] = await Promise.all([
  readFile(resolve(artifactDirectory, '_headers'), 'utf8'),
  readFile(resolve(artifactDirectory, '_routes.json'), 'utf8'),
]);

if (selfTest) {
  runSelfTest(headersSource, routesSource);
  console.log(
    `Cloudflare Pages validator self-test passed against ${artifactDirectory}: real artifact accepted; ` +
      'extra /login exclusion; specific override, broad, and duplicate header blocks; missing immutable ' +
      'block; missing cache removal; missing app no-cache; and missing immutable cache setting rejected',
  );
} else {
  validateArtifact(headersSource, routesSource);
  console.log(
    `Cloudflare Pages routing, cache, and static security headers verified in ${artifactDirectory}`,
  );
}
