#!/usr/bin/env node
// Builds the mobile app's web files: the same Next.js app, exported as
// static files into .mobile-build/out, which Capacitor copies into the
// Android and iOS projects (see capacitor.config.ts and docs/mobile.md).
//
// A static export can't hold API routes or any page that needs a
// server, so the build runs on a copy of the project with those left
// out. The app gets its data from the deployed website instead, at
// MOBILE_API_BASE_URL, which the build passes to the app as
// NEXT_PUBLIC_API_BASE_URL.

import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const work = join(root, '.mobile-build');

// Next reads these from the project folder, so the copy needs them.
const ENV_FILES = [
  '.env',
  '.env.local',
  '.env.production',
  '.env.production.local',
];

// Left out of the copy: what the app doesn't need, and server-only
// parts a static export can't build.
const SKIP_COPY = new Set([
  '.git',
  '.next',
  '.mobile-build',
  'node_modules',
  'android',
  'ios',
  'out',
  'coverage',
  'src/__e2e__',
]);
const SERVER_ONLY = [
  'src/app/api', // the app calls the website's API
  'src/app/r', // short links are opened on the website
  'src/app/join', // invites are accepted on the website
  'src/app/opengraph-image.tsx', // link previews are the website's
  'src/middleware.ts',
  'src/instrumentation.ts',
];

function fail(message) {
  console.error(`mobile build: ${message}`);
  process.exit(1);
}

function loadEnvFiles() {
  // Read the same files Next would, without overriding the shell.
  for (const name of ENV_FILES) {
    const file = join(root, name);
    if (existsSync(file)) process.loadEnvFile?.(file);
  }
}

const shellEnv = { ...process.env };
loadEnvFiles();
const env = { ...process.env, ...shellEnv };

const apiBase = env.MOBILE_API_BASE_URL?.trim().replace(/\/+$/, '');
if (!apiBase) {
  fail(
    'set MOBILE_API_BASE_URL to the website the app talks to, ' +
      'for example https://crm.example.com'
  );
}
let parsed;
try {
  parsed = new URL(apiBase);
} catch {
  fail(`MOBILE_API_BASE_URL is not a web address: ${apiBase}`);
}
if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost') {
  fail('MOBILE_API_BASE_URL must start with https://');
}
for (const name of [
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
]) {
  if (!env[name]?.trim())
    fail(`set ${name}; the app signs in with Supabase directly`);
}

rmSync(work, { recursive: true, force: true });
mkdirSync(work);

// Entry by entry: Node won't copy a folder into a folder inside it.
const keep = (source) =>
  !SKIP_COPY.has(relative(root, source).split('\\').join('/'));
for (const entry of readdirSync(root)) {
  const source = join(root, entry);
  if (!keep(source)) continue;
  cpSync(source, join(work, entry), { recursive: true, filter: keep });
}
for (const rel of SERVER_ONLY) {
  rmSync(join(work, rel), { recursive: true, force: true });
}
// Share the installed packages instead of copying them.
symlinkSync(join(root, 'node_modules'), join(work, 'node_modules'), 'junction');

// Webpack, not Turbopack: Turbopack won't follow the node_modules link
// out of the copy, and outside it would pick up the real project's
// middleware.
const next = join(root, 'node_modules', 'next', 'dist', 'bin', 'next');
const result = spawnSync(process.execPath, [next, 'build', '--webpack'], {
  cwd: work,
  env: {
    ...env,
    NEXT_PUBLIC_API_BASE_URL: apiBase,
    PETER2_MOBILE_BUILD: '1',
  },
  stdio: 'inherit',
});
if (result.status !== 0) fail('next build failed');

const out = join(work, 'out');
if (!existsSync(join(out, 'index.html'))) fail('the export has no index.html');
if (existsSync(join(out, 'api'))) fail('the export should not contain api/');
console.log(
  `mobile build: ${readdirSync(out).length} entries in ${relative(root, out)}; ` +
    'run `npx cap sync` to copy them into android/ and ios/'
);
