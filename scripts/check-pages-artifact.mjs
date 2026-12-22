import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const artifactDirectory = resolve(process.argv[2] ?? '.svelte-kit/cloudflare');
const [headersSource, routesSource] = await Promise.all([
  readFile(resolve(artifactDirectory, '_headers'), 'utf8'),
  readFile(resolve(artifactDirectory, '_routes.json'), 'utf8'),
]);

/** @param {string} message */
function fail(message) {
  throw new Error(`Invalid Cloudflare Pages artifact: ${message}`);
}

/** @param {string} path */
function rulesFor(path) {
  const lines = headersSource.split(/\r?\n/);
  const routeIndex = lines.findIndex((line) => line.trim() === path);
  if (routeIndex === -1) fail(`missing ${path} header route`);

  const rules = new Map();
  for (const line of lines.slice(routeIndex + 1)) {
    if (!/^\s/.test(line)) break;
    const match = /^\s+([^:]+):\s*(.*)$/.exec(line);
    if (match) rules.set(match[1].toLowerCase(), match[2]);
  }
  return rules;
}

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

for (const path of ['/_app/*', '/favicon.png']) {
  const rules = rulesFor(path);
  for (const [name, expectedValue] of expectedPolicies) {
    if (rules.get(name) !== expectedValue) {
      fail(`${path} must set ${name} to ${JSON.stringify(expectedValue)}`);
    }
  }
}

const routes = JSON.parse(routesSource);
for (const path of ['/_app/version.json', '/_app/immutable/*', '/favicon.png']) {
  if (!routes.exclude?.includes(path)) fail(`${path} must bypass the worker`);
}

console.log(`Cloudflare Pages static security headers verified in ${artifactDirectory}`);
