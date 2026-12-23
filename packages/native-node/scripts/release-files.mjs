#!/usr/bin/env node
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The binaries of a release come from one run of the "ANGLE bundles" workflow and from nowhere else: the addon of every
// platform (packages/native-node/prebuilds) and the three ANGLE bundles (packages/angle-<platform>/bundle).
//
//   release-files.mjs record <platform> <bundle archive> <out.json>   the workflow: what this job built, and from which
//                                                                     sources; also prints the SHA-256 lines
//   release-files.mjs stage <artifacts dir> --sums <file>             before packing a release: checks the run's
//                                                                     artifacts and puts their files into the packages
//   release-files.mjs check [<platform>]                              prepublishOnly: the packages hold exactly the
//                                                                     staged files, none changed, missing or added
//
// <artifacts dir> has the run's artifacts, one folder each: angle-<platform>/ and native-node-<platform>/. <file> has
// the SHA-256 lines from the run's page (job summaries), so a file changed after the run is noticed.
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installBundle } from '../../angle/install-bundle.mjs';
import { extractTarGz } from '../../angle/tar.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES = path.resolve(root, '..');
export const PLATFORMS = ['linux-x64', 'win32-x64', 'darwin-arm64'];
const RECORD = 'release-record.json';
const STAGED = path.join(root, RECORD); // gitignored

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const fileSha256 = (file) => sha256(readFileSync(file));
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));

/** Every source and pin the addon and the bundles are built from, as one hash (the same on every OS). */
export function sourceHash(packages = PACKAGES) {
  const hash = createHash('sha256');
  const add = (relative) =>
    hash
      .update(`${relative}\n`)
      .update(
        readFileSync(path.join(packages, relative), 'utf8').replaceAll(
          '\r\n',
          '\n',
        ),
      );
  const walk = (relative) => {
    const entries = readdirSync(path.join(packages, relative), {
      withFileTypes: true,
    }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!['node_modules', 'build', 'dist'].includes(entry.name))
          walk(child);
      } else if (
        /(^|\/)CMakeLists\.txt$|\.(c|cc|cpp|h|hh|hpp|inc|cmake)$/.test(child)
      )
        add(child);
    }
  };
  walk('native/runtime');
  walk('native-node/src');
  for (const file of [
    'native-node/CMakeLists.txt',
    'native-node/scripts/build.mjs',
    'native-node/scripts/fetch-third-party.sh',
    'angle/build.sh',
    'angle/inventory.py',
    'angle/pins.env',
  ])
    add(file);
  return hash.digest('hex');
}

const version = (packages = PACKAGES) =>
  json(path.join(packages, 'native-node/package.json')).version;

/** The addons under <dir>/<platform>/node-<abi>/: { 'node-137': sha256 }. */
function addons(dir, platform) {
  const at = path.join(dir, platform);
  const found = {};
  for (const abi of existsSync(at) ? readdirSync(at).sort() : [])
    found[abi] = fileSha256(path.join(at, abi, 'iwn_native.node'));
  return found;
}

function record(platform, archive, out) {
  const entry = {
    platform,
    version: version(),
    commit: process.env.GITHUB_SHA ?? null,
    run: process.env.GITHUB_RUN_ID ?? null,
    sources: sourceHash(),
    archive: { name: path.basename(archive), sha256: fileSha256(archive) },
    bundle: fileSha256(
      path.join(PACKAGES, `angle-${platform}/bundle/BUNDLE.files`),
    ),
    addons: addons(path.join(root, 'prebuilds'), platform),
  };
  writeFileSync(out, `${JSON.stringify(entry, null, 2)}\n`);
  for (const line of sums(entry)) console.log(line);
}

/** The lines the workflow prints for a record: "<sha256>  <file>". */
export const sums = (entry) => [
  `${entry.archive.sha256}  ${entry.archive.name}`,
  ...Object.entries(entry.addons).map(
    ([abi, hash]) => `${hash}  ${entry.platform}/${abi}/iwn_native.node`,
  ),
];

/**
 * Checks a run's artifacts against each other, the SHA-256 lines of its page and this checkout. Returns the problems and
 * the records.
 */
export function verify(dir, sumsText, packages = PACKAGES) {
  const problems = [];
  const records = [];
  const listed = new Map(
    [...sumsText.matchAll(/\b([0-9a-f]{64})\s+(\S+)/g)].map((m) => [
      m[2],
      m[1],
    ]),
  );
  for (const platform of PLATFORMS) {
    const at = path.join(dir, `native-node-${platform}`);
    if (!existsSync(path.join(at, RECORD))) {
      problems.push(`${platform}: no ${RECORD} (did its job fail?)`);
      continue;
    }
    const entry = json(path.join(at, RECORD));
    records.push(entry);
    const problem = (what) => problems.push(`${platform}: ${what}`);
    if (entry.platform !== platform)
      problem(`the record is for ${entry.platform}`);
    if (entry.version !== version(packages))
      problem(
        `built as version ${entry.version}, this checkout is ${version(packages)}`,
      );
    if (entry.sources !== sourceHash(packages))
      problem("built from other sources than this checkout's");
    const archive = path.join(dir, `angle-${platform}`, entry.archive.name);
    if (!existsSync(archive)) problem(`${archive} is missing`);
    else if (fileSha256(archive) !== entry.archive.sha256)
      problem(`${entry.archive.name} is not the file the record names`);
    const found = addons(
      path.join(at, 'packages/native-node/prebuilds'),
      platform,
    );
    if (
      !Object.keys(entry.addons).length ||
      JSON.stringify(found) !== JSON.stringify(entry.addons)
    )
      problem('the addon is not the file the record names');
    for (const line of sums(entry)) {
      const [hash, name] = line.split('  ');
      if (listed.get(name) !== hash)
        problem(
          `${name} is ${listed.has(name) ? 'another file than' : 'not in'} the run page's SHA-256 list`,
        );
    }
  }
  for (const key of ['run', 'commit', 'sources'])
    if (new Set(records.map((r) => r[key])).size > 1)
      problems.push(`the artifacts are not from one run: different ${key}`);
  return { problems, records };
}

const fail = (problems) => {
  for (const problem of problems) console.error(`release-files: ${problem}`);
  process.exit(1);
};

function stage(dir, sumsFile) {
  const { problems, records } = verify(dir, readFileSync(sumsFile, 'utf8'));
  // The bundle the addon was tested with is the one in the archive.
  for (const entry of records) {
    const at = mkdtempSync(path.join(tmpdir(), 'iwn-release-'));
    try {
      extractTarGz(
        path.resolve(dir, `angle-${entry.platform}`, entry.archive.name),
        at,
      );
      if (fileSha256(path.join(at, 'BUNDLE.files')) !== entry.bundle)
        problems.push(
          `${entry.platform}: the addon was tested with another bundle`,
        );
    } finally {
      rmSync(at, { recursive: true, force: true });
    }
  }
  if (problems.length) fail(problems);
  rmSync(path.join(root, 'prebuilds'), { recursive: true, force: true });
  for (const entry of records) {
    installBundle(
      entry.platform,
      path.join(dir, `angle-${entry.platform}`, entry.archive.name),
    );
    for (const abi of Object.keys(entry.addons)) {
      const to = path.join(root, 'prebuilds', entry.platform, abi);
      mkdirSync(to, { recursive: true });
      copyFileSync(
        path.join(
          dir,
          `native-node-${entry.platform}/packages/native-node/prebuilds`,
          entry.platform,
          abi,
          'iwn_native.node',
        ),
        path.join(to, 'iwn_native.node'),
      );
    }
  }
  const { version: built, sources, run, commit } = records[0];
  writeFileSync(
    STAGED,
    `${JSON.stringify({ version: built, sources, run, commit, files: stagedFiles(PACKAGES) }, null, 2)}\n`,
  );
  console.log(
    `release-files: staged run ${run} (commit ${commit}), version ${built}`,
  );
}

/** Every file below a package folder: { 'relative/path': sha256 }; {} when the folder is missing. */
function files(dir) {
  const found = {};
  if (existsSync(dir))
    for (const entry of readdirSync(dir, {
      recursive: true,
      withFileTypes: true,
    }))
      if (!entry.isDirectory()) {
        const file = path.join(entry.parentPath, entry.name);
        found[path.relative(dir, file).split(path.sep).join('/')] =
          entry.isFile() ? fileSha256(file) : 'not a file';
      }
  return found;
}

/** The folders a release's binaries are in, below packages/. */
const FOLDERS = [
  'native-node/prebuilds',
  ...PLATFORMS.map((platform) => `angle-${platform}/bundle`),
];
const stagedFiles = (packages) =>
  Object.fromEntries(
    FOLDERS.map((folder) => [folder, files(path.join(packages, folder))]),
  );

/**
 * Compares the packages with what `stage` recorded: the same version and sources, and in each folder exactly the staged
 * files, nothing changed, missing or added. `only`: one platform's bundle.
 */
export function differences(staged, packages = PACKAGES, only) {
  const problems = [];
  if (staged.version !== version(packages))
    problems.push(
      `staged for version ${staged.version}, this checkout is ${version(packages)}`,
    );
  if (staged.sources !== sourceHash(packages))
    problems.push("staged for other sources than this checkout's");
  for (const folder of only ? [`angle-${only}/bundle`] : FOLDERS) {
    const want = staged.files[folder] ?? {};
    const got = files(path.join(packages, folder));
    for (const file of new Set([...Object.keys(want), ...Object.keys(got)]))
      if (want[file] !== got[file])
        problems.push(
          `packages/${folder}/${file} ${!(file in want) ? 'was not staged' : !(file in got) ? 'is missing' : 'is not the staged file'}`,
        );
  }
  return problems;
}

function check(only) {
  if (!existsSync(STAGED))
    fail([
      'nothing is staged: the binaries of a release come from the "ANGLE bundles" workflow (release-files.mjs stage, README.md "Releases")',
    ]);
  const problems = differences(json(STAGED), PACKAGES, only);
  if (problems.length) fail(problems);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'record' && rest.length === 3) record(...rest);
  else if (command === 'stage' && rest.length === 3 && rest[1] === '--sums')
    stage(path.resolve(rest[0]), rest[2]);
  else if (
    command === 'check' &&
    (rest.length === 0 || PLATFORMS.includes(rest[0]))
  )
    check(rest[0]);
  else {
    console.error(
      'usage: release-files.mjs record <platform> <bundle archive> <out.json> | stage <artifacts dir> --sums <file> | check [<platform>]',
    );
    process.exit(2);
  }
}
