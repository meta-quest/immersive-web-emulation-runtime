#!/usr/bin/env bash
# Copyright (c) Meta Platforms, Inc. and affiliates.
#
# This source code is licensed under the MIT license found in the
# LICENSE file in the root directory of this source tree.

# The last check before an upload: <packed> holds one tarball for every package of the changesets "fixed" group and nothing
# else, each complete and at this version. Moves them to <release>, numbered in dependency order: a package comes after
# the ones it needs.
#
#   VERSION=<version> scripts/check-npm-release.sh <packed> <release>
#
# Run it in the checkout that packed them: the binaries must be the ones release-files.mjs staged there, and the template
# APK the one in packages/native-metavr/prebuilt.
set -euo pipefail
packed=$1 release=$2
record=packages/native-node/release-record.json
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fail() {
  echo "::error::$1" >&2
  exit 1
}
tarball() { # <package name>
  local file=${1#@}
  echo "${file//\//-}-$VERSION.tgz"
}

group=$(jq -ec '.fixed[0]' .changeset/config.json)
names=$(jq -er '.[]' <<< "$group")
while read -r name; do
  file=$(tarball "$name")
  echo "Checking $file"
  [[ -f $packed/$file ]] || fail "$file is missing"
  tar -xOf "$packed/$file" package/package.json > "$tmp/package.json"
  problems=$(jq -r --arg name "$name" --arg version "$VERSION" --arg dir "packages/${name#@iwer/}" --argjson group "$group" '
    def problem(ok; text): if ok then empty else text end;
    ((.dependencies // {}) + (.optionalDependencies // {}) | to_entries[] | select(.key | IN($group[])) |
      problem(.value == $version; "\(.key) is \(.value), not \($version)")),
    ((.dependencies, .devDependencies, .peerDependencies, .optionalDependencies) | . // {} | to_entries[] |
      problem(.value | test("^(workspace|file|link|portal):") | not; "\(.key) is \(.value)")),
    problem(.name == $name; "the name is \(.name)"),
    problem(.version == $version; "the version is \(.version)"),
    problem(.private != true; "the package is private"),
    problem(.repository.url == "git+https://github.com/meta-quest/immersive-web-emulation-runtime.git";
      "the repository is \(.repository.url)"),
    problem(.repository.directory == $dir; "the repository directory is \(.repository.directory), not \($dir)")
  ' "$tmp/package.json")
  [[ -z $problems ]] || fail "$file: ${problems//$'\n'/; }"
  # For tsort: "<needed package> <package>"; a pair of equal names is a package without any.
  jq -r --argjson group "$group" '.name as $name | $name,
    ((.dependencies // {}) + (.optionalDependencies // {}) + (.peerDependencies // {}) | keys[] | select(IN($group[]))) |
    "\(.) \($name)"' "$tmp/package.json" >> "$tmp/needs"
done <<< "$names"

metavr=$packed/$(tarball @iwer/native-metavr)
template=$(sha256sum < packages/native-metavr/prebuilt/iwer-native-template.apk)
[[ $(tar -xOf "$metavr" package/packager/templates.json | jq -r .bundled.sha256) == "${template%% *}" ]] ||
  fail "$metavr names another template APK"
[[ $(tar -xOf "$metavr" package/prebuilt/iwer-native-template.apk | sha256sum) == "$template" ]] ||
  fail "$metavr holds another template APK"

# "native-node/prebuilds" and "angle-<platform>/bundle": exactly the staged files, byte for byte.
folders=$(jq -er '.files | keys[]' "$record")
while read -r folder; do
  file=$(tarball "@iwer/${folder%%/*}")
  echo "Checking the binaries in $file"
  rm -rf "$tmp/package"
  tar -xzf "$packed/$file" -C "$tmp" "package/${folder#*/}"
  jq -r --arg folder "$folder" '.files[$folder] | to_entries[] | "\(.value)  \(.key)"' "$record" > "$tmp/sums"
  (cd "$tmp/package/${folder#*/}" && sha256sum --check --strict --quiet "$tmp/sums") ||
    fail "$file does not hold the staged binaries"
  [[ $(find "$tmp/package" -type f | wc -l) -eq $(wc -l < "$tmp/sums") ]] || fail "$file holds more than the staged binaries"
done <<< "$folders"

mkdir "$release"
order=$(tsort "$tmp/needs")
i=0
while read -r name; do
  file=$(tarball "$name")
  mv "$packed/$file" "$release/$(printf '%02d' "$i")-$file"
  i=$((i + 1))
done <<< "$order"
rmdir "$packed" || fail "a tarball in $packed is not in the fixed group"
