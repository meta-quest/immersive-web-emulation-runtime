/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Release engineering of the headset host: package shape (lockstep with @iwer/native), the bundled template APK
// (resolution + checksum), prepublish, and the staging checks it shares with @iwer/native.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveTemplate, TemplateError } from '../packager/src/template.ts';
import { templateCheck } from '../src/cli/doctor.ts';
import { buildTestTemplate, scratchDir } from '../packager/test/helpers.ts';
// @ts-expect-error: plain .mjs release scripts have no type declarations
import * as stage from '../../native/release/stage-package.mjs';

const { checkStage, contentProblems, stagedPackageJson } = stage;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const core = JSON.parse(
  readFileSync(path.join(root, '../native/package.json'), 'utf8'),
);
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

describe('package shape', () => {
  test('a public IWER package in lockstep with @iwer/native: same version, fixed group, exact core dependency', () => {
    assert.equal(pkg.name, '@iwer/native-metavr');
    assert.equal(pkg.private, undefined);
    assert.equal(pkg.version, core.version);
    const changesets = JSON.parse(
      readFileSync(path.join(root, '../../.changeset/config.json'), 'utf8'),
    );
    assert.ok(
      changesets.fixed.some(
        (g: string[]) =>
          g.includes('@iwer/native') && g.includes('@iwer/native-metavr'),
      ),
    );
    // workspace:* publishes as the exact version: the CLI runs only with the core it was released with.
    assert.deepEqual(pkg.dependencies, { '@iwer/native': 'workspace:*' });
    assert.deepEqual(pkg.bin, { 'iwer-native': 'bin/iwer-native.mjs' });
    assert.equal(
      pkg.scripts.prepublishOnly,
      'pnpm run build && node release/prepublish.mjs',
    );
    assert.equal(pkg.scripts.prepack, 'node release/prepublish.mjs --pack');
    assert.equal(pkg.scripts.postpack, 'node release/prepublish.mjs --restore');
    assert.equal(
      pkg.scripts['release:ready'],
      'node release/prepublish.mjs --check',
    );
    assert.deepEqual(pkg.publishConfig, { access: 'public' });
    assert.equal(pkg.license, 'MIT');
    assert.equal(pkg.engines.node, core.engines.node);
  });

  test('files whitelist ships the CLI, the template and licences, nothing else', () => {
    assert.deepEqual(pkg.files, [
      'bin/',
      'lib/',
      '!lib/**/*.map',
      '!lib/**/*.d.ts.map',
      'packager/templates.json',
      'prebuilt/iwer-native-template.apk',
      'README.md',
      'LICENSE',
      'THIRD_PARTY_NOTICES.txt',
    ]);
  });

  test("LICENSE and THIRD_PARTY_NOTICES.txt are the core package's (the template APK is built from its sources)", () => {
    for (const f of ['LICENSE', 'THIRD_PARTY_NOTICES.txt'])
      assert.equal(
        readFileSync(path.join(root, f), 'utf8'),
        readFileSync(path.join(root, '../native', f), 'utf8'),
        `${f} differs from ../native/${f}: copy it (pnpm --filter @iwer/native run release:notices writes both)`,
      );
  });

  test('the README opens with the alpha disclaimer and says it is unrelated to the metavr CLI', () => {
    const readme = readFileSync(path.join(root, 'README.md'), 'utf8');
    const head = readme.split('\n').slice(0, 12).join('\n');
    assert.match(head, /alpha/i);
    assert.match(head, /not every web API is supported/i);
    assert.match(readme, /unrelated to the `metavr` CLI/);
    assert.match(readme, /@meta-quest\/metavr/);
  });

  test('README links only to files the package ships, or to absolute URLs', () => {
    const readme = readFileSync(path.join(root, 'README.md'), 'utf8');
    for (const m of readme.matchAll(/\]\((?!https?:|#)([^)#]+)/g)) {
      const target = m[1]!;
      assert.ok(
        pkg.files.some(
          (f: string) =>
            f === target || (f.endsWith('/') && target.startsWith(f)),
        ),
        `README links to ${target}, which is not in "files"`,
      );
    }
  });

  test('the shipped docs carry no internal-only content', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'iwn-metavr-docs-'));
    for (const f of [
      'README.md',
      'THIRD_PARTY_NOTICES.txt',
      'LICENSE',
      'packager/templates.json',
      'package.json',
    ])
      (mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }),
        cpSync(path.join(root, f), path.join(dir, f)));
    assert.deepEqual(contentProblems(dir), []);
  });

  test('the staged package.json depends on the exact core version, and a workspace range is refused', () => {
    assert.deepEqual(stagedPackageJson(pkg).dependencies, {
      '@iwer/native': pkg.version,
    });
    const dir = mkdtempSync(path.join(os.tmpdir(), 'iwn-metavr-range-'));
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
    assert.match(
      checkStage(dir).join('\n'),
      /@iwer\/native is "workspace:\*", which npm cannot install/,
    );
  });

  test('a staged copy without the template is refused; the core package must not carry an APK', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'iwn-metavr-stage-'));
    const put = (f: string, s: string) => (
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }),
      writeFileSync(path.join(dir, f), s)
    );
    put(
      'package.json',
      JSON.stringify({ name: '@iwer/native-metavr', version: '1.0.0' }),
    );
    put('packager/templates.json', JSON.stringify({ bundled: null }));
    assert.match(checkStage(dir).join('\n'), /no "bundled" template/);
    const coreDir = mkdtempSync(path.join(os.tmpdir(), 'iwn-core-stage-'));
    mkdirSync(path.join(coreDir, 'prebuilt'), { recursive: true });
    writeFileSync(path.join(coreDir, 'prebuilt', 'x.apk'), 'apk');
    writeFileSync(
      path.join(coreDir, 'package.json'),
      JSON.stringify({ name: '@iwer/native', version: '1.0.0' }),
    );
    assert.match(
      checkStage(coreDir).join('\n'),
      /an APK in a package that ships no packager\/templates\.json/,
    );
  });
});

describe('bundled template (alpha delivery)', () => {
  async function fakePackage(opts: { tamper?: boolean; file?: string } = {}) {
    const dir = scratchDir('bundled');
    const tpl = await buildTestTemplate(dir);
    writeFileSync(
      path.join(dir, 'package.json'),
      '{"name":"@iwer/native-metavr"}\n',
    );
    mkdirSync(path.join(dir, 'packager'), { recursive: true });
    mkdirSync(path.join(dir, 'prebuilt'), { recursive: true });
    const apk = path.join(dir, 'prebuilt', 'iwer-native-template.apk');
    writeFileSync(apk, tpl.buffer);
    writeFileSync(
      path.join(dir, 'packager', 'templates.json'),
      JSON.stringify({
        bundled: {
          file: opts.file ?? 'prebuilt/iwer-native-template.apk',
          version: '0.1.0-test',
          sha256: sha256(tpl.buffer),
          size: tpl.buffer.length,
        },
        template: null,
      }),
    );
    if (opts.tamper) appendFileSync(apk, Buffer.from([0]));
    return { dir, apk, tpl };
  }

  test('is used before the pinned download and the checkout template, verified', async () => {
    const { dir, apk, tpl } = await fakePackage();
    const fetchImpl = (() => {
      throw new Error('must not download');
    }) as unknown as typeof fetch;
    const t = await resolveTemplate({ root: dir, env: {}, fetchImpl });
    assert.equal(t.source, 'bundled');
    assert.equal(t.file, apk);
    assert.equal(t.sha256, sha256(tpl.buffer));
  });

  test('an explicit --template still wins', async () => {
    const { dir, tpl } = await fakePackage();
    const t = await resolveTemplate({ root: dir, env: {}, explicit: tpl.file });
    assert.equal(t.source, 'explicit');
  });

  test('a tampered bundled template is refused with a reinstall hint', async () => {
    const { dir } = await fakePackage({ tamper: true });
    await assert.rejects(
      resolveTemplate({ root: dir, env: {} }),
      (e: unknown) =>
        e instanceof TemplateError &&
        /does not match its checksum/.test(e.message) &&
        /reinstall/.test(e.message),
    );
  });

  test('a bundled path outside the package is refused', async () => {
    const { dir } = await fakePackage({ file: '../evil.apk' });
    await assert.rejects(
      resolveTemplate({ root: dir, env: {} }),
      /must be a path inside the package/,
    );
  });

  test('a listed but missing bundled file asks for a reinstall, not a checkout build', async () => {
    const { dir, apk } = await fakePackage();
    const { rmSync } = await import('node:fs');
    rmSync(apk);
    await assert.rejects(
      resolveTemplate({ root: dir, env: {} }),
      (e: unknown) =>
        e instanceof TemplateError &&
        /bundled with @iwer\/native-metavr is missing/.test(e.message) &&
        /reinstall/.test(e.message) &&
        !/build-template/.test(e.message),
    );
  });

  test('doctor reports the bundled template with its checksum verified', async () => {
    const { dir, apk, tpl } = await fakePackage();
    const ok = templateCheck({
      nodeVersion: '24.0.0',
      env: {},
      projectRoot: dir,
      exec: null as never,
      templateRoot: dir,
    });
    assert.equal(ok.status, 'ok');
    assert.match(
      ok.summary,
      new RegExp(
        `bundled, runtime 0\\.1\\.0-test, sha256 verified \\(${sha256(tpl.buffer).slice(0, 16)}`,
      ),
    );
    assert.doesNotMatch(ok.summary, /milestone|not published/);
    appendFileSync(apk, Buffer.from([0]));
    const bad = templateCheck({
      nodeVersion: '24.0.0',
      env: {},
      projectRoot: dir,
      exec: null as never,
      templateRoot: dir,
    });
    assert.equal(bad.status, 'fail');
    assert.match(bad.summary, /does not match its checksum/);
    const { rmSync } = await import('node:fs');
    rmSync(apk);
    const gone = templateCheck({
      nodeVersion: '24.0.0',
      env: {},
      projectRoot: dir,
      exec: null as never,
      templateRoot: dir,
    });
    assert.equal(gone.status, 'fail');
    assert.match(gone.hint!, /Reinstall @iwer\/native-metavr/);
  });

  test('the committed templates.json bundles nothing (the tree never holds the binary)', () => {
    const t = JSON.parse(
      readFileSync(path.join(root, 'packager', 'templates.json'), 'utf8'),
    );
    assert.equal(t.bundled, null);
  });
});

describe('release/prepublish.mjs (pnpm release)', () => {
  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync(
      process.execPath,
      [path.join(root, 'release/prepublish.mjs'), ...args],
      {
        encoding: 'utf8',
        env: { ...process.env, ...env },
      },
    );

  test('refuses to publish without the template APK', () => {
    const r = run(['--check'], {
      IWN_TEMPLATE_APK: path.join(os.tmpdir(), 'no-such-template.apk'),
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no template APK at .*no-such-template\.apk/);
    assert.match(r.stderr, /release\/build-release\.sh/);
  });

  test('--pack fails when a named IWN_TEMPLATE_APK is missing', () => {
    const r = run(['--pack'], {
      IWN_TEMPLATE_APK: path.join(os.tmpdir(), 'no-such-template.apk'),
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no template APK at .*no-such-template\.apk/);
  });

  test(
    '--pack without a template packs as before and warns the tarball is not publishable',
    { skip: existsSync(path.join(root, 'prebuilt/iwer-native-template.apk')) },
    () => {
      const file = path.join(root, 'packager/templates.json');
      const before = readFileSync(file, 'utf8');
      const env = { ...process.env };
      delete env.IWN_TEMPLATE_APK;
      const r = spawnSync(
        process.execPath,
        [path.join(root, 'release/prepublish.mjs'), '--pack'],
        { encoding: 'utf8', env },
      );
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, /must not be published/);
      assert.equal(readFileSync(file, 'utf8'), before);
    },
  );

  // What broke 2.9.1: `pnpm pack` shipped the APK while packager/templates.json said "bundled": null. A copy of the
  // package is packed for real, its hooks included, so the hook and the script are tested together.
  test(
    'a plain pack of a tree with the template names it in the tarball, and refuses one from another version',
    {
      skip: existsSync(path.join(root, 'lib/src/index.js'))
        ? false
        : 'lib/ is not built',
    },
    async () => {
      const dir = scratchDir('prepack');
      const copy = path.join(dir, 'native-metavr');
      cpSync(path.join(root, '../native/release'), `${dir}/native/release`, {
        recursive: true,
      });
      for (const f of ['bin', 'lib', 'release', 'README.md', 'LICENSE'])
        cpSync(path.join(root, f), path.join(copy, f), { recursive: true });
      for (const f of ['THIRD_PARTY_NOTICES.txt', 'packager/templates.json'])
        cpSync(path.join(root, f), path.join(copy, f), { recursive: true });
      const { devDependencies: _, ...manifest } = pkg;
      writeFileSync(
        path.join(copy, 'package.json'),
        JSON.stringify({
          ...manifest,
          dependencies: { '@iwer/native': pkg.version },
        }),
      );
      const templates = path.join(copy, 'packager/templates.json');
      const before = readFileSync(templates, 'utf8');
      const apk = path.join(copy, 'prebuilt/iwer-native-template.apk');
      mkdirSync(path.dirname(apk));
      const env = { ...process.env };
      delete env.IWN_TEMPLATE_APK;
      const pack = () =>
        spawnSync('npm', ['pack', '--pack-destination', dir], {
          cwd: copy,
          encoding: 'utf8',
          env,
          shell: process.platform === 'win32',
        });

      const stale = await buildTestTemplate(dir, {
        meta: { runtimeVersion: '0.0.1' },
      });
      writeFileSync(apk, stale.buffer);
      const refused = pack();
      assert.notEqual(refused.status, 0);
      assert.match(
        refused.stderr,
        /runtime version 0\.0\.1 != package version/,
      );

      const tpl = await buildTestTemplate(dir, {
        meta: { runtimeVersion: pkg.version },
      });
      writeFileSync(apk, tpl.buffer);
      const packed = pack();
      assert.equal(packed.status, 0, packed.stderr);
      const tarball = `iwer-native-metavr-${pkg.version}.tgz`;
      const read = (file: string) =>
        execFileSync('tar', ['-xzOf', tarball, `package/${file}`], {
          cwd: dir,
          maxBuffer: 1 << 26,
        });
      const { bundled } = JSON.parse(String(read('packager/templates.json')));
      assert.equal(bundled.file, 'prebuilt/iwer-native-template.apk');
      assert.equal(bundled.version, pkg.version);
      assert.equal(bundled.sha256, sha256(read(bundled.file)));
      // postpack puts the tree's null back
      assert.equal(readFileSync(templates, 'utf8'), before);
    },
  );

  test('--restore leaves the tree\'s "bundled": null alone', () => {
    const file = path.join(root, 'packager/templates.json');
    const before = readFileSync(file, 'utf8');
    assert.equal(JSON.parse(before).bundled, null);
    assert.equal(run(['--restore']).status, 0);
    assert.equal(readFileSync(file, 'utf8'), before);
  });
});
