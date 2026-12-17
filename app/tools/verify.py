import hashlib
import json
import os
import sys
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["HF_HOME"] = str(ROOT / "data/huggingface")
    os.environ["MPLCONFIGDIR"] = str(ROOT / "data/matplotlib")
    manifest = json.loads((ROOT / "MODEL_MANIFEST.json").read_text(encoding="utf-8"))
    for filename, expected in manifest["sha256"].items():
        path = ROOT / filename
        if not path.is_file():
            raise RuntimeError("필수 파일이 없습니다: " + filename)
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if digest != expected:
            raise RuntimeError("필수 파일 내용이 배포본과 다릅니다: " + filename)
    from raytalk_model.inference import load_cxformer, load_densenet, check_runtime_config
    check_runtime_config()
    load_cxformer()
    load_densenet()
    import pymysql, cryptography
    node = json.loads((ROOT / "NODE_MANIFEST.json").read_text())
    if hashlib.sha256((ROOT / "vendor/node/node.exe").read_bytes()).hexdigest() != node["node_sha256"]:
        raise RuntimeError("Node 실행 파일을 확인하지 못했습니다.")
    print("두 체크포인트·보정값·전용 전처리 및 필수 패키지 확인 완료", flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("환경 확인 실패: " + str(exc), flush=True)
        sys.exit(1)
