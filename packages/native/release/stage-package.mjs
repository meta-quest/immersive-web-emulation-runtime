#!/usr/bin/env node
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Stages an npm package of the native runtime for the public alpha and checks it. Never publishes. Shared by
// @iwer/native (this package, the default) and @iwer/native-metavr (--package ../native-metavr; its
// release/prepublish.mjs uses the same checks).
//
//   node release/stage-package.mjs [--package <dir>] [--template <apk>] [--out <dir>] [--pack]
//        [--allow-missing-template] [--json]
//
// 1. Copies the `files` whitelist of <package>/package.json into <out>/package (default <package>/release/out/package)
//    and writes a package.json there without dev-only fields: a dry run of what `pnpm release` publishes from the
//    tree. --template <apk> (@iwer/native-metavr only) bundles the release template: copied to
//    prebuilt/iwer-native-template.apk in the copy, opened with the packer's template reader (contract check), and
//    recorded with its sha256/size/runtime version as "bundled" in the copy's packager/templates.json. The tree never
//    holds the 40 MB binary or its checksum.
// 2. Checks the copy: LICENSE, THIRD_PARTY_NOTICES.txt and README (alpha disclaimer first) present; lib/ built and
//    VERSION == package.json version; a package that ships packager/templates.json has its bundled template, matching
//    the sha256; no sources, tests, keystores, maps or node_modules; tarball within budget.
// 3. Runs `npm pack --dry-run --json` in the copy and prints the file list and a size report
//    (writes <out>/pack-dry-run.json and <out>/size-report.md). With --pack it also writes the tarball to <out>/.
// Exit 1 when a check fails.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { isMain, PKG, walk } from './lib.mjs';

/** Tarball budget (gzip). The template APK is most of it; see RELEASE.md "Size report". */
export const TARBALL_BUDGET_BYTES = 24 * 1024 * 1024;
export const FORBIDDEN = [
  /(^|\/)node_modules\//,
  /(^|\/)test\//,
  /\.test\.[cm]?[jt]s$/,
  /\.(jks|p12|pfx|keystore|pem|key)$/i,
  /\.map$/,
  /(^|\/)\.env/,
  /(^|\/)\.npmrc$/,
];

/**
 * Material that must never reach the public package: build-machine paths, review metadata and project labels.
 * Checked in every text file of the staged copy; the template APK is checked separately (its strings come from the
 * build). Names that belong to the publishing organisation (its hosts, repositories and tools) are not listed here:
 * put them in a file, one regular expression per line (matched case-insensitively; empty lines and lines starting
 * with # are skipped), and point IWN_CONTENT_DENYLIST at it.
 */
export const CONTENT_DENYLIST = [
  /Differential Revision/i,
  /\bD\d{8,}\b/,
  /\/home\/[a-z0-9_.-]+\//i,
  /\/data\/users\//i,
  /iwer-native-work/i,
  // project-internal metadata: work-stream labels, milestones
  /\(stream [A-Z]\)/,
  /\bstreams? [A-N]\b(?![-'.\w])/,
  /\bmilestone M\d\b/i,
];

/** CONTENT_DENYLIST plus the patterns in the file IWN_CONTENT_DENYLIST names, when it is set. */
export function contentDenylist(env = process.env) {
  if (!env.IWN_CONTENT_DENYLIST) return CONTENT_DENYLIST;
  const extra = readFileSync(env.IWN_CONTENT_DENYLIST, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => new RegExp(l, 'i'));
  return [...CONTENT_DENYLIST, ...extra];
}

const TEXT_FILE = /\.(m?js|cjs|d\.ts|json|md|txt)$|(^|\/)LICENSE$/;

/** Lines of the staged copy's text files that match one of `patterns`: [{file, line, pattern}]. */
export function contentProblems(dir, patterns = contentDenylist()) {
  const hits = [];
  for (const f of walk(dir)) {
    if (!TEXT_FILE.test(f)) continue;
    const lines = readFileSync(path.join(dir, f), 'utf8').split('\n');
    lines.forEach((text, i) => {
      for (const re of patterns)
        if (re.test(text))
          hits.push({ file: f, line: i + 1, pattern: String(re) });
    });
  }
  return hits;
}

export function stagedPackageJson(pkg) {
  const out = { ...pkg };
  delete out.private;
  delete out.devDependencies;
  delete out.scripts; // build, test and publish hooks: nothing a user of the package runs
  // `npm pack` in the staged copy leaves pnpm's workspace ranges in; the native packages are released in lockstep, so
  // each means this version (what `pnpm pack` writes for workspace:*).
  if (out.dependencies)
    out.dependencies = Object.fromEntries(
      Object.entries(out.dependencies).map(([name, range]) => [
        name,
        range === 'workspace:*' ? pkg.version : range,
      ]),
    );
  return out;
}

/** Expand package.json "files" (dirs, files, `*` patterns, `!` negations) against the tree; returns relative paths. */
export function whitelist(root, files) {
  const include = new Set();
  const negations = files
    .filter((f) => f.startsWith('!'))
    .map((f) => globToRe(f.slice(1)));
  for (const entry of files.filter((f) => !f.startsWith('!'))) {
    const rel = entry.replace(/\/$/, '');
    if (rel.includes('*')) {
      // the files under the part before the first wildcard that the whole pattern matches
      const base = rel.slice(0, rel.lastIndexOf('/', rel.indexOf('*')) + 1);
      const re = globToRe(rel);
      for (const f of walk(path.join(root, base)))
        if (re.test(base + f)) include.add(base + f);
      continue;
    }
    const abs = path.join(root, rel);
    if (!existsSync(abs)) continue;
    if (statSync(abs).isDirectory())
      for (const f of walk(abs)) include.add(`${rel}/${f}`);
    else include.add(rel);
  }
  return [...include].filter((f) => !negations.some((re) => re.test(f))).sort();
}

function globToRe(glob) {
  const re = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0000')
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '(?:.*/)?')
    .replace(/\u0001/g, '.*');
  return new RegExp(`^${re}$`);
}

/** Files a staged package must carry besides the licences, README, lib/ entry and its bins. */
export const REQUIRED = {
  '@iwer/native': [
    'compat/data/surface-snapshot.json',
    'release/template-assets.json',
    'runtime/core/js/bootstrap.js',
  ],
  '@iwer/native-metavr': ['lib/src/cli/main.js', 'packager/templates.json'],
};

export function checkStage(
  dir,
  { allowMissingTemplate = false, env = process.env } = {},
) {
  const problems = [];
  const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  if (pkg.private) problems.push('staged package.json still has "private"');
  for (const field of [
    'dependencies',
    'optionalDependencies',
    'peerDependencies',
  ])
    for (const [name, range] of Object.entries(pkg[field] ?? {}))
      if (/^(workspace|file|link):/.test(range))
        problems.push(
          `package.json ${field}: ${name} is "${range}", which npm cannot install`,
        );
  for (const f of [
    'LICENSE',
    'THIRD_PARTY_NOTICES.txt',
    'README.md',
    'lib/src/index.js',
    'lib/src/index.d.ts',
    ...Object.values(pkg.bin ?? {}),
    ...(REQUIRED[pkg.name] ?? []),
  ])
    if (!existsSync(path.join(dir, f))) problems.push(`missing ${f}`);
  // What @iwer/native/preludes hands to @iwer/native-node: without one of them no page starts.
  const assetList = path.join(dir, 'release/template-assets.json');
  if (pkg.name === '@iwer/native' && existsSync(assetList)) {
    const { preludes, workerPreludes } = JSON.parse(
      readFileSync(assetList, 'utf8'),
    );
    for (const f of new Set([...preludes, ...workerPreludes]))
      if (!existsSync(path.join(dir, f))) problems.push(`missing ${f}`);
  }
  if (existsSync(path.join(dir, 'README.md'))) {
    const head = readFileSync(path.join(dir, 'README.md'), 'utf8')
      .split('\n')
      .slice(0, 12)
      .join('\n');
    if (!/alpha/i.test(head) || !/not (every|all) web api/i.test(head))
      problems.push(
        'README.md must open with the alpha disclaimer (alpha + "not every web API is supported")',
      );
  }
  const versionJs = path.join(dir, 'lib/src/version.js');
  if (
    existsSync(versionJs) &&
    !readFileSync(versionJs, 'utf8').includes(JSON.stringify(pkg.version)) // generated like iwer's
  )
    problems.push(
      `lib/src/version.js does not say ${pkg.version}: rebuild (pnpm run build)`,
    );
  // Only the package that ships the template (@iwer/native-metavr) has packager/templates.json.
  const shipsTemplate = existsSync(path.join(dir, 'packager/templates.json'));
  const templates = shipsTemplate
    ? JSON.parse(
        readFileSync(path.join(dir, 'packager/templates.json'), 'utf8'),
      )
    : {};
  const b = templates.bundled;
  if (!shipsTemplate) {
    if (walk(dir).some((f) => f.endsWith('.apk')))
      problems.push(
        'an APK in a package that ships no packager/templates.json',
      );
  } else if (!b) {
    if (!allowMissingTemplate)
      problems.push(
        'packager/templates.json has no "bundled" template (run release/build-release.sh)',
      );
  } else {
    const apk = path.join(dir, b.file);
    if (!existsSync(apk))
      problems.push(`bundled template ${b.file} missing from the package`);
    else {
      const sha = createHash('sha256').update(readFileSync(apk)).digest('hex');
      if (sha !== b.sha256)
        problems.push(
          `bundled template ${b.file}: sha256 ${sha} != templates.json ${b.sha256}`,
        );
      if (b.version !== pkg.version)
        problems.push(
          `bundled template runtime version ${b.version} != package version ${pkg.version}: rebuild the template (release/build-release.sh)`,
        );
      if (b.size !== undefined && statSync(apk).size !== b.size)
        problems.push(
          `bundled template ${b.file}: size ${statSync(apk).size} != templates.json ${b.size}`,
        );
    }
  }
  for (const h of contentProblems(dir, contentDenylist(env)))
    problems.push(
      `internal-only content in package: ${h.file}:${h.line} matches ${h.pattern}`,
    );
  for (const f of walk(dir)) {
    if (FORBIDDEN.some((re) => re.test(f)))
      problems.push(`forbidden file in package: ${f}`);
    if (/\.ts$/.test(f) && !/\.d\.ts$/.test(f))
      problems.push(`TypeScript source in package: ${f}`);
    if (/\.(m?js|d\.ts)$/.test(f)) {
      const m = /\/\/# sourceMappingURL=(\S+)\s*$/.exec(
        readFileSync(path.join(dir, f), 'utf8'),
      );
      if (
        m &&
        !m[1].startsWith('data:') &&
        !existsSync(path.join(dir, path.dirname(f), m[1]))
      )
        problems.push(
          `${f} points at a source map the package does not ship (${m[1]}): build without maps`,
        );
    }
  }
  return problems;
}

export const BUNDLED_TEMPLATE_PATH = 'prebuilt/iwer-native-template.apk';

/** Put the release template into a staged package and record it in the copy's templates.json. */
export async function bundleTemplate(stage, apkFile) {
  const { openTemplate } = await import(
    path.join(stage, 'lib', 'packager', 'src', 'template.js')
  );
  const buffer = readFileSync(apkFile);
  const t = openTemplate(apkFile, buffer, 'explicit'); // throws when the contract is not met
  if (t.meta.synthesized)
    throw new Error(
      `${apkFile} has no assets/iwn/template.json: not a release template`,
    );
  if (t.meta.nativeBuild && t.meta.nativeBuild !== 'release')
    throw new Error(
      `${apkFile} is a ${t.meta.nativeBuild} native build (PKG-3 wants release)`,
    );
  const dest = path.join(stage, BUNDLED_TEMPLATE_PATH);
  mkdirSync(path.dirname(dest), { recursive: true });
  writeFileSync(dest, buffer);
  const file = path.join(stage, 'packager', 'templates.json');
  const json = JSON.parse(readFileSync(file, 'utf8'));
  json.bundled = {
    file: BUNDLED_TEMPLATE_PATH,
    version: t.meta.runtimeVersion,
    sha256: t.sha256,
    size: buffer.length,
  };
  writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
  return json.bundled;
}

export function sizeReport(packJson, dir) {
  const files = packJson.files ?? [];
  const byTop = new Map();
  for (const f of files) {
    const top = f.path.includes('/')
      ? f.path.slice(0, f.path.indexOf('/'))
      : f.path;
    byTop.set(top, (byTop.get(top) ?? 0) + f.size);
  }
  const apk = files.find((f) => f.path.endsWith('.apk'));
  const apkGz = apk
    ? gzipSync(readFileSync(path.join(dir, apk.path)), { level: 9 }).length
    : 0;
  const mb = (n) => `${(n / 1048576).toFixed(2)} MB`;
  const lines = [
    `# ${packJson.name} ${packJson.version}: npm package size report`,
    '',
    `| | bytes | |`,
    '|---|---|---|',
    `| tarball (gzip, what users download) | ${packJson.size} | ${mb(packJson.size)} |`,
    `| unpacked | ${packJson.unpackedSize} | ${mb(packJson.unpackedSize)} |`,
    `| files | ${files.length} | |`,
    ...(apk
      ? [
          `| template APK (unpacked / gzip -9) | ${apk.size} / ${apkGz} | ${mb(apk.size)} / ${mb(apkGz)} |`,
        ]
      : []),
    '',
    '| path | unpacked bytes |',
    '|---|---|',
    ...[...byTop.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `| ${k} | ${v} |`),
    '',
    `Budget: tarball <= ${mb(TARBALL_BUDGET_BYTES)} (${packJson.size <= TARBALL_BUDGET_BYTES ? 'OK' : 'OVER'}).`,
  ];
  return lines.join('\n');
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      package: { type: 'string' },
      template: { type: 'string' },
      out: { type: 'string' },
      pack: { type: 'boolean' },
      'allow-missing-template': { type: 'boolean' },
      json: { type: 'boolean' },
    },
  });
  const root = path.resolve(values.package ?? PKG);
  const out = path.resolve(values.out ?? path.join(root, 'release', 'out'));
  const stage = path.join(out, 'package');
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (!existsSync(path.join(root, 'lib', 'src', 'index.js'))) {
    process.stderr.write('stage: lib/ is not built; run npm run build first\n');
    process.exit(1);
  }
  for (const f of whitelist(root, pkg.files)) {
    mkdirSync(path.dirname(path.join(stage, f)), { recursive: true });
    cpSync(path.join(root, f), path.join(stage, f));
  }
  writeFileSync(
    path.join(stage, 'package.json'),
    `${JSON.stringify(stagedPackageJson(pkg), null, 2)}\n`,
  );
  if (values.template)
    await bundleTemplate(stage, path.resolve(values.template));
  const problems = checkStage(stage, {
    allowMissingTemplate: values['allow-missing-template'],
  });
  const listed = contentDenylist().length - CONTENT_DENYLIST.length;
  process.stderr.write(
    `stage: content check: ${CONTENT_DENYLIST.length} built-in patterns, ${process.env.IWN_CONTENT_DENYLIST ? `${listed} from IWN_CONTENT_DENYLIST` : 'IWN_CONTENT_DENYLIST not set'}\n`,
  );
  const npm = process.env.NPM ?? 'npm';
  const dry = JSON.parse(
    execFileSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: stage,
      encoding: 'utf8',
    }),
  )[0];
  writeFileSync(
    path.join(out, 'pack-dry-run.json'),
    `${JSON.stringify(dry, null, 2)}\n`,
  );
  const report = sizeReport(dry, stage);
  writeFileSync(path.join(out, 'size-report.md'), `${report}\n`);
  if (dry.size > TARBALL_BUDGET_BYTES)
    problems.push(
      `tarball ${dry.size} bytes exceeds the ${TARBALL_BUDGET_BYTES} budget`,
    );
  if (values.pack && !problems.length) {
    const name = execFileSync(
      npm,
      ['pack', '--ignore-scripts', '--pack-destination', out],
      { cwd: stage, encoding: 'utf8' },
    )
      .trim()
      .split('\n')
      .pop();
    process.stdout.write(`stage: wrote ${path.join(out, name)}\n`);
  }
  if (values.json)
    process.stdout.write(
      `${JSON.stringify({ problems, dryRun: dry }, null, 2)}\n`,
    );
  else {
    process.stdout.write(
      `${dry.files.map((f) => `${String(f.size).padStart(10)}  ${f.path}`).join('\n')}\n\n${report}\n`,
    );
    if (problems.length)
      process.stderr.write(
        `\nstage: ${problems.length} problem(s)\n${problems.map((p) => `  - ${p}`).join('\n')}\n`,
      );
    else process.stdout.write(`\nstage: OK. Staged at ${stage}\n`);
  }
  process.exitCode = problems.length ? 1 : 0;
}
