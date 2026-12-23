#!/usr/bin/env python3
# Stand-in for build/mac/find_sdk.py (see sdk_info.py next to it).
import os
import sys
E = os.environ
if '--print_sdk_path' in sys.argv: print(E['IWN_MAC_SDK_PATH'])
if '--print_bin_path' in sys.argv: print(E.get('IWN_MAC_DEVELOPER_DIR', '/Library/Developer/CommandLineTools') + '/usr/bin/')
if '--print_sdk_build' in sys.argv: print(E['IWN_MAC_SDK_BUILD'])
print(E['IWN_MAC_SDK_VERSION'])
