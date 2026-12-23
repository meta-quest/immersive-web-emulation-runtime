#!/usr/bin/env python3
# Stand-in for build/config/apple/sdk_info.py when build.sh generates darwin-arm64 ninja files on another host
# (IWN_DARWIN_SPLIT=gn): prints the Mac's SDK facts, given by the IWN_MAC_* variables build.sh passes.
import os
import sys
E = os.environ
ver = E['IWN_MAC_SDK_VERSION']  # e.g. 27.2
s = {
  'sdk_build': E['IWN_MAC_SDK_BUILD'],
  'sdk_path': E['IWN_MAC_SDK_PATH'],
  'sdk_platform_path': E.get('IWN_MAC_DEVELOPER_DIR', '/Library/Developer/CommandLineTools'),
  'sdk_version': ver,
  'xcode_build': E['IWN_MAC_OS_BUILD'],
  'xcode_version': ver.replace('.', '').ljust(4, '0'),
  'xcode_version_int': int(ver.replace('.', '').ljust(4, '0')),
  'xcode_version_verbatim': ver,
  'machine_os_build': E['IWN_MAC_OS_BUILD'],
}
want_sdk = '--get_sdk_info' in sys.argv
want_machine = '--get_machine_info' in sys.argv
for k in sorted(s):
  if k.startswith('sdk_') and not want_sdk: continue
  if k == 'machine_os_build' and not want_machine: continue
  v = s[k]
  if '--create_symlink_at' in sys.argv and '_path' in k:
    a = sys.argv
    link = a[a.index('--create_symlink_at') + 1]
    rbd = a[a.index('--root_build_dir') + 1] if '--root_build_dir' in a else '.'
    import os
    v = os.path.join(rbd, link, os.path.basename(v))
  print('%s=%s' % (k, ('"%s"' % v) if isinstance(v, str) else v))
