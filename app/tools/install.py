"""Create an installation-local venv. Invoked by the native launcher, never by a shell."""
import importlib
import hashlib
import json
import os
import shutil
import subprocess
import sys
import venv
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def run(args):
    result = subprocess.run(args, cwd=ROOT)
    if result.returncode:
        raise RuntimeError("패키지 설치가 완료되지 않았습니다. 인터넷 연결과 설치 로그를 확인해 주세요.")


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if sys.version_info[:2] != (3, 12):
        raise RuntimeError("동봉된 설치 프로그램으로 Python 3.12를 준비해 주세요.")
    root = ROOT / ".venv"
    python = root / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if root.exists():
        probe = subprocess.run([str(python), "-c", "import sys;print(sys.version_info[:2])"], capture_output=True, text=True) if python.exists() else None
        if not probe or probe.returncode or "(3, 12)" not in probe.stdout:
            print("이 PC에 맞게 Python 환경을 다시 구성합니다…", flush=True)
            shutil.rmtree(root)
    print("RayTalk 전용 Python 환경을 준비하고 있습니다…", flush=True)
    venv.EnvBuilder(with_pip=True).create(root)
    wheels = ROOT / "wheels"
    wheel_args = ["--no-index", "--find-links", str(wheels)] if wheels.exists() and any(wheels.glob("*.whl")) else []
    if wheel_args:
        print("동봉된 Windows 패키지 파일을 확인하고 있습니다…", flush=True)
        manifest = json.loads((ROOT / "WHEELS_SHA256.json").read_text())
        for name, expected in manifest.items():
            path = wheels / name
            if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != expected:
                raise RuntimeError("설치 패키지 파일을 확인하지 못했습니다: " + name)
    run([str(python), "-m", "pip", "install", "--disable-pip-version-check", *wheel_args, "--upgrade", "pip==25.1.1"])
    print("분석 및 사이트 패키지를 설치하고 있습니다…" + (" 동봉된 설치 패키지를 사용합니다." if wheel_args else " 인터넷 연결이 필요합니다."), flush=True)
    if wheel_args:
        run([str(python), "-m", "pip", "install", "--disable-pip-version-check", *wheel_args, "-r", str(ROOT / "requirements-offline.lock")])
    else:
        run([str(python), "-m", "pip", "install", "--disable-pip-version-check", "-r", str(ROOT / "requirements.txt")])
        run([str(python), "-m", "pip", "install", "--disable-pip-version-check", "--index-url", "https://download.pytorch.org/whl/cpu", "-r", str(ROOT / "requirements-model.txt")])
    print("파일과 패키지를 확인하고 있습니다…", flush=True)
    run([str(python), str(ROOT / "tools/verify.py")])
    print("RAYTALK_INSTALL_COMPLETE", flush=True)
    print("설치가 완료되었습니다. 연결 설정을 저장한 후 실행해 주세요.", flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("설치 오류: " + str(exc), flush=True)
        sys.exit(1)
