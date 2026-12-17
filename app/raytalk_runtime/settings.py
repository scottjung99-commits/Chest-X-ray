"""Installation-relative settings; no account names or machine-specific paths shipped."""
import ctypes
import json
import os
import secrets
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]

DATA = ROOT / "data"
DEFAULTS = {
    "mysql_mode": "dedicated", "mysql_bin": "", "mysql_host": "127.0.0.1",
    "mysql_port": 3307, "mysql_user": "raytalk", "mysql_database": "raytalk",
    "web_port": 3000, "ollama_url": "http://127.0.0.1:11434", "ollama_model": "",
    "device": "cpu", "llm_timeout": 180, "mysql_data_path": "data/mysql",
}


def legacy_values():
    path = ROOT / ".env"
    if not path.exists(): return {}
    result = {}
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            k,v=line.split("=",1);result[k.strip()]=v.strip().strip('"').strip("'")
    return result


def data_version(cfg):
    import re
    datadir=ROOT/cfg.get("mysql_data_path","data/mysql")
    info=datadir/"mysql_upgrade_info"
    candidates=[(info, r"(\d+\.\d+\.\d+)"),
        (datadir.parent/"server.log", r"Version: '?([0-9]+\.[0-9]+\.[0-9]+)"),
        (DATA/"logs/mysql.log", r"Version: '?([0-9]+\.[0-9]+\.[0-9]+)")]
    for path,pattern in candidates:
        if path.is_file():
            matches=re.findall(pattern,path.read_text(encoding="utf-8-sig",errors="ignore"))
            if matches:return tuple(map(int,matches[-1].split(".")))
    return None


def legacy_settings():
    env=legacy_values()
    if not (ROOT/"private-data/mysql/data/mysql").is_dir() or not env.get("DATA_ENCRYPTION_KEY"): return None
    cfg=DEFAULTS | {"mysql_database":env.get("DB_NAME","cxr_workspace"),"mysql_user":env.get("DB_USER","cxr_app"),
        "mysql_port":int(env.get("DB_PORT","3307")),"web_port":int(env.get("PORT","3000")),"mysql_data_path":"private-data/mysql/data"}
    version=data_version(cfg)
    if version:cfg["mysql_series"]=".".join(map(str,version[:2]))
    return cfg


def load_settings():
    path = DATA / "settings.json"
    if not path.exists():
        raise RuntimeError("런처에서 ‘연결 설정’을 열어 MySQL과 Ollama를 설정해 주세요.")
    cfg = DEFAULTS | json.loads(path.read_text(encoding="utf-8"))
    cfg["llm_timeout"] = int(cfg["llm_timeout"])
    if cfg["llm_timeout"] == 35:
        cfg["llm_timeout"] = 180
    if not 1 <= cfg["llm_timeout"] <= 600:
        raise ValueError("Ollama 대기시간은 1~600초 사이로 입력해 주세요.")
    for key in ("mysql_port", "web_port"):
        cfg[key] = int(cfg[key])
        if not 1024 <= cfg[key] <= 65535:
            raise ValueError("포트는 1024~65535 사이로 입력해 주세요.")
    if cfg["mysql_mode"] not in ("dedicated", "existing"):
        raise ValueError("MySQL 연결 방식이 올바르지 않습니다.")
    if cfg["mysql_host"] not in ("localhost", "127.0.0.1"):
        raise ValueError("로컬 MySQL 주소를 입력해 주세요.")
    if cfg["ollama_url"] not in ("http://127.0.0.1:11434", "http://localhost:11434"):
        raise ValueError("Ollama는 이 PC의 기본 로컬 주소를 사용해 주세요.")
    if cfg["device"] not in ("cpu", "auto", "cuda"):
        raise ValueError("장치 설정이 올바르지 않습니다.")
    if not __import__("re").fullmatch(r"[A-Za-z0-9_]{1,64}", cfg["mysql_database"]):
        raise ValueError("데이터베이스 이름은 영문·숫자·밑줄로 입력해 주세요.")
    selected=(ROOT/cfg.get("mysql_data_path","data/mysql")).resolve()
    if not selected.is_relative_to(ROOT.resolve()): raise ValueError("데이터 경로는 RayTalk 폴더 안에 있어야 합니다.")
    if cfg["mysql_mode"]=="dedicated" and not __import__("re").fullmatch(r"[A-Za-z0-9_]{1,64}",cfg["mysql_user"]): raise ValueError("DB 사용자 이름을 확인해 주세요.")
    return cfg


def atomic_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(".new")
    temp.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
    os.chmod(temp, 0o600)
    temp.replace(path)


def _dpapi(data, decrypt=False):
    from ctypes import wintypes
    class Blob(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("data", ctypes.POINTER(ctypes.c_byte))]
    buf = ctypes.create_string_buffer(data)
    src = Blob(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_byte)))
    dst = Blob()
    api = ctypes.windll.crypt32.CryptUnprotectData if decrypt else ctypes.windll.crypt32.CryptProtectData
    if not api(ctypes.byref(src), None, None, None, None, 1, ctypes.byref(dst)):
        raise ctypes.WinError()
    try:
        return ctypes.string_at(dst.data, dst.size)
    finally:
        ctypes.windll.kernel32.LocalFree(dst.data)


def save_secrets(values):
    DATA.mkdir(parents=True, exist_ok=True)
    content = json.dumps(values).encode()
    content = b"DP1" + _dpapi(content) if os.name == "nt" else b"RAW" + content
    path = DATA / "secrets.bin"
    temp = path.with_suffix(".new")
    temp.write_bytes(content)
    os.chmod(temp, 0o600)
    temp.replace(path)


def load_secrets(create=False):
    path = DATA / "secrets.bin"
    if not path.exists():
        if not create:
            raise RuntimeError("연결 설정에서 설정을 저장해 주세요.")
        values = {"data_key": secrets.token_hex(32), "auth_rate_secret": secrets.token_hex(32), "dedicated_root": secrets.token_urlsafe(28),
                  "dedicated_password": secrets.token_urlsafe(28), "mysql_password": ""}
        env=legacy_values()
        if env.get("DATA_ENCRYPTION_KEY"):
            for field,key in [("data_key","DATA_ENCRYPTION_KEY"),("auth_rate_secret","AUTH_RATE_SECRET")]:
                value=env.get(key,"")
                if not __import__("re").fullmatch(r"[a-fA-F0-9]{64}",value): raise RuntimeError("기존 .env 암호화 키를 확인해 주세요.")
                values[field]=value
            values["mysql_password"]=env.get("DB_PASSWORD","")
            values["dedicated_password"]=env.get("DB_PASSWORD",values["dedicated_password"])
            credentials=ROOT/"private-data/mysql/admin-credentials.txt"
            if credentials.exists():
                for line in credentials.read_text(encoding="utf-8-sig").splitlines():
                    if line.startswith("ROOT_PASSWORD="):values["dedicated_root"]=line.split("=",1)[1].strip()
        save_secrets(values)
        return values
    raw = path.read_bytes()
    if raw[:3] == b"DP1":
        if os.name != "nt":
            raise RuntimeError("Windows에서 보호한 설정은 같은 Windows 계정에서 열어야 합니다.")
        raw = _dpapi(raw[3:], True)
    elif raw[:3] == b"RAW":
        raw = raw[3:]
    else:
        raise RuntimeError("보호된 설정 파일을 읽을 수 없습니다.")
    return json.loads(raw)
