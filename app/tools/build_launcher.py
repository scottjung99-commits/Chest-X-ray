"""Rebuild the native Windows launcher with the Zig cross compiler."""
import importlib.util
import os
import subprocess
import sys
from pathlib import Path
root = Path(__file__).resolve().parents[1]
if not importlib.util.find_spec("ziglang"):
    raise SystemExit("먼저 python -m pip install ziglang==0.17.1 을 실행해 주세요.")
resource = root / "tools/launcher.res"
subprocess.run([sys.executable, "-m", "ziglang", "rc", "/fo", str(resource), "--", str(root / "tools/launcher.rc")], cwd=root, check=True)
args = [sys.executable, "-m", "ziglang", "cc", "-target", "x86_64-windows-gnu", "-Os", "-s", "-Wl,/subsystem:windows", "-municode",
        str(root / "tools/launcher.c"), str(resource), "-o", str(root / "RayTalk.exe"), "-lbcrypt", "-ladvapi32", "-lshell32", "-lgdi32"]
subprocess.run(args, check=True)
print("RayTalk.exe 빌드 완료")
