"""Own only RayTalk's processes. Never stop a pre-existing MySQL/Ollama service."""
import atexit
import hashlib
import json
import os
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import webbrowser
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from filelock import FileLock, Timeout
import pymysql
from raytalk_runtime.settings import ROOT
from raytalk_runtime.settings import DATA, load_settings, load_secrets, atomic_json, data_version
from raytalk_runtime.ollama import client, tags

FLAGS = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0


def say(message):
    print(message, flush=True)


def port_open(port):
    with socket.socket() as sock:
        sock.settimeout(.3)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def stop():
    path = DATA / "runtime.json"
    if not path.exists():
        say("종료할 RayTalk 서버가 없습니다.")
        return
    state = json.loads(path.read_text(encoding="utf-8"))
    expected = hashlib.sha256(load_secrets()["data_key"].encode()).hexdigest()[:20]
    if state.get("instance") != expected:
        raise RuntimeError("이 설치 폴더의 실행 정보가 아니어서 종료하지 않았습니다.")
    if state.get("phase") == "starting":
        atomic_json(DATA / "stop.request", {"token": state["token"]})
        say("준비 중인 작업이 정리되면 RayTalk을 종료합니다…")
    else:
        with client() as http:
            health = http.get(state["url"] + "/api/health", timeout=3).json()
            if health.get("application") != "RayTalk" or health.get("instance") != state["instance"]:
                raise RuntimeError("실행 중인 프로그램의 소유권을 확인할 수 없어 종료하지 않았습니다.")
            response = http.post(state["url"] + "/_control/stop", headers={"X-RayTalk-Control": state["token"]}, timeout=5)
            response.raise_for_status()
    say("RayTalk 종료를 요청했습니다…")
    deadline = time.monotonic() + 240
    while path.exists() and time.monotonic() < deadline:
        time.sleep(.2)
    if path.exists():
        raise RuntimeError("종료가 진행 중입니다. 런처 로그를 확인해 주세요.")
    say("RayTalk 종료 완료")


def mysql_login(cfg, password):
    return pymysql.connect(host="127.0.0.1", port=cfg["mysql_port"], user="root", password=password,
        connect_timeout=2, read_timeout=5, write_timeout=5, autocommit=True)


def start_mysql(cfg, private):
    if cfg["mysql_mode"] == "existing":
        say("설정한 MySQL 서버에 연결하고 있습니다…")
        return None
    binary = Path(cfg["mysql_bin"])
    if not binary.is_file():
        raise RuntimeError("연결 설정에서 설치된 MySQL의 mysqld.exe를 선택해 주세요.")
    if port_open(cfg["mysql_port"]):
        raise RuntimeError(f"MySQL 포트 {cfg['mysql_port']}가 사용 중입니다. 연결 설정에서 빈 포트를 지정하거나 ‘설치된 MySQL에 연결’을 선택해 주세요.")
    basedir = binary.parent.parent
    datadir = ROOT / cfg.get("mysql_data_path", "data/mysql")
    log = DATA / "logs/mysql.log"
    log.parent.mkdir(parents=True, exist_ok=True)
    if (datadir/"mysql").is_dir():
        import re
        saved=data_version(cfg)
        installed=subprocess.run([str(binary),"--version"],capture_output=True,text=True,creationflags=FLAGS)
        match=re.search(r"Ver (\d+)\.(\d+)\.(\d+)",installed.stdout)
        actual=tuple(map(int,match.groups())) if match else None
        if saved and (not actual or actual[:2]!=saved[:2] or actual<saved):
            raise RuntimeError("기존 DB는 MySQL "+".".join(map(str,saved))+"을 사용했습니다. 같은 주요 버전의 동일하거나 최신 패치 실행 파일을 선택해 주세요. 자동 업그레이드 및 다운그레이드는 수행하지 않습니다.")
        if cfg.get("mysql_data_path")=="private-data/mysql/data" and not saved:
            raise RuntimeError("기존 DB 버전을 확인할 수 없습니다. 기존 private-data/mysql/server.log 또는 mysql_upgrade_info를 보존해 주세요.")
    args = [str(binary), "--no-defaults", "--basedir=" + str(basedir), "--datadir=" + str(datadir)]
    if not (datadir / "mysql").is_dir():
        if datadir.exists() and any(datadir.iterdir()):
            raise RuntimeError("MySQL 초기화가 끝나지 않은 폴더가 있습니다. data/logs/mysql.log를 확인해 주세요. 기존 데이터를 자동으로 지우지 않습니다.")
        say("RayTalk 전용 데이터베이스를 처음 준비하고 있습니다…")
        datadir.mkdir(parents=True, exist_ok=True)
        with log.open("ab") as output:
            result = subprocess.run(args + ["--initialize-insecure"], stdout=output, stderr=output, creationflags=FLAGS, timeout=180)
        if result.returncode:
            raise RuntimeError("전용 MySQL 초기화에 실패했습니다. data/logs/mysql.log에서 원인을 확인해 주세요.")
    say("데이터베이스 시작 중…")
    output = log.open("ab")
    platform_args = ["--socket="] if os.name != "nt" else []
    proc = subprocess.Popen(args + platform_args + ["--bind-address=127.0.0.1", "--port=" + str(cfg["mysql_port"]),
        "--mysqlx=0", "--local-infile=0", "--secure-file-priv=NULL", "--performance-schema=OFF",
        "--innodb-buffer-pool-size=128M", "--character-set-server=utf8mb4"],
        stdout=output, stderr=output, creationflags=FLAGS)
    proc._raytalk_log = output
    try:
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                raise RuntimeError("MySQL 서버가 시작되지 않았습니다. 설치된 MySQL 버전과 data/logs/mysql.log를 확인해 주세요.")
            for password in (private["dedicated_root"], ""):
                try:
                    with mysql_login(cfg, password) as conn:
                        cur = conn.cursor()
                        cur.execute("ALTER USER 'root'@'localhost' IDENTIFIED BY %s", (private["dedicated_root"],))
                        cur.execute(f"CREATE DATABASE IF NOT EXISTS `{cfg['mysql_database']}` CHARACTER SET utf8mb4")
                        for host in ("127.0.0.1", "localhost"):
                            cur.execute("CREATE USER IF NOT EXISTS %s@%s IDENTIFIED BY %s", (cfg["mysql_user"], host, private["dedicated_password"]))
                            cur.execute("ALTER USER %s@%s IDENTIFIED BY %s", (cfg["mysql_user"], host, private["dedicated_password"]))
                            cur.execute(f"GRANT ALL PRIVILEGES ON `{cfg['mysql_database']}`.* TO %s@%s", (cfg["mysql_user"],host))
                    say("데이터베이스 준비 완료")
                    return proc
                except pymysql.err.OperationalError:
                    pass
            time.sleep(.4)
        raise RuntimeError("데이터베이스 준비 시간이 초과되었습니다. MySQL 로그를 확인해 주세요.")
    except Exception:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(10)
            except subprocess.TimeoutExpired:
                proc.kill()
        output.close()
        raise


def ollama(cfg):
    proc = None
    connected = False
    try:
        names = tags(cfg["ollama_url"])
        connected = True
    except Exception:
        executable = shutil.which("ollama")
        if not executable:
            for path in [Path(os.environ.get("LOCALAPPDATA", "")) / "Programs/Ollama/ollama.exe",
                         Path(os.environ.get("PROGRAMFILES", "")) / "Ollama/ollama.exe"]:
                if path.is_file():
                    executable = str(path)
                    break
        if executable and not port_open(11434):
            say("Ollama 시작 중…")
            proc = subprocess.Popen([executable, "serve"], env=os.environ | {"OLLAMA_HOST":"127.0.0.1:11434"}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=FLAGS)
            for _ in range(30):
                try:
                    names = tags(cfg["ollama_url"])
                    connected = True
                    break
                except Exception:
                    time.sleep(.3)
            else:
                names = []
        else:
            names = []
    if not cfg["ollama_model"]:
        cfg["ollama_model"] = next((n for n in names if "gemma4" in n.lower()), None) or next((n for n in names if "gemma" in n.lower()), "")
    # Keep a selected model when discovery fails so the request reports its actual error.
    if cfg["ollama_model"] not in names and cfg["ollama_model"] + ":latest" in names:
        cfg["ollama_model"] += ":latest"
    if not connected:
        say("Ollama 서버에 연결할 수 없습니다. Ollama를 실행한 뒤 답변을 다시 시도해 주세요.")
    elif cfg["ollama_model"] and cfg["ollama_model"] in names:
        say("Ollama 연결 완료 · " + cfg["ollama_model"])
    elif cfg["ollama_model"]:
        say("선택한 Ollama 모델이 설치 목록에 없습니다 · " + cfg["ollama_model"] + " · 연결 설정에서 모델을 다시 선택해 주세요.")
    else:
        say("Ollama 서버 연결 완료 · 사용할 모델이 선택되지 않았습니다. 연결 설정에서 모델을 선택해 주세요.")
    return proc


def run(no_browser=False):
    cfg, private = load_settings(), load_secrets()
    url = f"http://127.0.0.1:{cfg['web_port']}"
    if port_open(cfg["web_port"]):
        with client() as http:
            try:
                health = http.get(url + "/api/health", timeout=2).json()
            except Exception:
                health = {}
        instance = hashlib.sha256(private["data_key"].encode()).hexdigest()[:20]
        if health.get("application") == "RayTalk" and health.get("instance") == instance:
            say("이미 실행 중인 RayTalk을 열었습니다.")
            if not no_browser:
                webbrowser.open(url)
            return
        raise RuntimeError("사이트 포트가 사용 중입니다. 연결 설정에서 다른 사이트 포트를 입력해 주세요.")
    DATA.mkdir(parents=True, exist_ok=True)
    lock = FileLock(str(DATA / "run.lock"), timeout=0)
    with lock:
        owned_mysql, owned_ollama, server = None, None, None
        stopping = threading.Event()
        token = secrets.token_urlsafe(32)
        instance = hashlib.sha256(private["data_key"].encode()).hexdigest()[:20]
        atomic_json(DATA / "runtime.json", {"pid": os.getpid(), "url": url, "instance": instance, "token": token, "phase": "starting"})
        def requested():
            path = DATA / "stop.request"
            try:
                return json.loads(path.read_text())["token"] == token
            except (OSError, ValueError, KeyError):
                return False
        try:
            owned_mysql = start_mysql(cfg, private)
            if requested():
                return
            owned_ollama = ollama(cfg)
            if requested():
                return
            os.environ["RAYTALK_DEVICE"] = cfg["device"]
            os.environ["HF_HUB_OFFLINE"] = "1"
            os.environ["TRANSFORMERS_OFFLINE"] = "1"
            os.environ["HF_HOME"] = str(DATA / "huggingface")
            os.environ["MPLCONFIGDIR"] = str(DATA / "matplotlib")
            say("새 모델 파일과 실행 환경을 확인하고 있습니다…")
            from raytalk_model.rules import check_runtime_config
            check_runtime_config()
            node = ROOT / "vendor/node/node.exe" if os.name == "nt" else Path(os.environ.get("RAYTALK_NODE_BIN") or shutil.which("node") or "")
            if not node.is_file(): raise RuntimeError("Python · 패키지 설치를 먼저 실행해 주세요. Node 실행 파일도 자동 준비됩니다.")
            env=os.environ.copy()
            env.update({"PORT":str(cfg["web_port"]),"APP_ORIGIN":url,"DB_HOST":"127.0.0.1","DB_PORT":str(cfg["mysql_port"]),
                "DB_NAME":cfg["mysql_database"],"DB_USER":cfg["mysql_user"],
                "DB_PASSWORD":private["dedicated_password"] if cfg["mysql_mode"]=="dedicated" else private["mysql_password"],
                "DATA_ENCRYPTION_KEY":private["data_key"],"AUTH_RATE_SECRET":private["auth_rate_secret"],
                "PYTHON_BIN":sys.executable,"GRADCAM_DIR":str(ROOT/"private-data/gradcam"),
                "OLLAMA_MODEL":cfg["ollama_model"],"OLLAMA_TIMEOUT_MS":str(int(cfg["llm_timeout"])*1000),
                "RAYTALK_CONTROL_TOKEN":token,"RAYTALK_INSTANCE":instance})
            with pymysql.connect(host="127.0.0.1",port=cfg["mysql_port"],user=env["DB_USER"],password=env["DB_PASSWORD"],connect_timeout=5) as conn:
                cur=conn.cursor();cur.execute("SELECT @@server_uuid");env["RAYTALK_DB_INSTANCE"]=cur.fetchone()[0]
            say("사이트 데이터베이스 구조를 확인하고 있습니다…")
            setup=subprocess.run([str(node),str(ROOT/"bootstrap.mjs")],env=env,cwd=ROOT,creationflags=FLAGS,timeout=60)
            if setup.returncode: raise RuntimeError("DB 준비에 실패했습니다. 연결 계정의 DB 생성·테이블 변경 권한을 확인해 주세요.")
            server=subprocess.Popen([str(node),str(ROOT/"server.mjs")],env=env,cwd=ROOT,creationflags=FLAGS)
            for attempt in range(80):
                if server.poll() is not None: raise RuntimeError("사이트 서버가 시작되지 않았습니다. 실행 로그를 확인해 주세요.")
                try:
                    with client() as http:
                        result=http.get(url+"/api/health",timeout=2);result.raise_for_status()
                        if result.json().get("instance")==instance: break
                except Exception: time.sleep(.25)
            else: raise RuntimeError("사이트 서버 준비 시간이 초과되었습니다.")
            atomic_json(DATA / "runtime.json", {"pid": os.getpid(), "url": url, "instance": instance, "token": token, "phase": "ready"})
            say("RAYTALK_READY " + url)
            say("RayTalk 실행 완료 · 로그인 화면을 열었습니다.")
            if not no_browser: webbrowser.open(url)
            signal.signal(signal.SIGINT, lambda *a: stopping.set())
            if hasattr(signal, "SIGTERM"):
                signal.signal(signal.SIGTERM, lambda *a: stopping.set())
            while not stopping.wait(.5):
                if requested():
                    break
                if server.poll() is not None:
                    if server.returncode == 0: break
                    raise RuntimeError("사이트 서버가 종료되었습니다.")
                if owned_mysql and owned_mysql.poll() is not None:
                    raise RuntimeError("전용 MySQL 서버가 종료되어 RayTalk을 종료합니다.")
        finally:
            if server:
                say("RayTalk 서버 종료 중…")
                if server.poll() is None:
                    try:
                        with client() as http:
                            http.post(url+"/_control/stop",headers={"X-RayTalk-Control":token},timeout=5)
                        server.wait(160)
                    except (Exception,subprocess.TimeoutExpired):
                        server.terminate()
                        server.wait(10)
            if owned_mysql and owned_mysql.poll() is None:
                say("데이터베이스 종료 중…")
                try:
                    with mysql_login(cfg, private["dedicated_root"]) as conn:
                        conn.cursor().execute("SHUTDOWN")
                except pymysql.err.OperationalError:
                    pass
                try:
                    owned_mysql.wait(30)
                except subprocess.TimeoutExpired:
                    # Only this exact child handle is terminated; no process-name kills.
                    owned_mysql.terminate()
                    owned_mysql.wait(10)
                owned_mysql._raytalk_log.close()
            if owned_ollama and owned_ollama.poll() is None:
                owned_ollama.terminate()
                try:
                    owned_ollama.wait(5)
                except subprocess.TimeoutExpired:
                    owned_ollama.kill()
            path = DATA / "runtime.json"
            if path.exists():
                state = json.loads(path.read_text(encoding="utf-8"))
                if state.get("token") == token:
                    path.unlink()
            request_path = DATA / "stop.request"
            if requested():
                request_path.unlink(missing_ok=True)
            say("RayTalk 종료 완료")


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    try:
        if len(sys.argv) > 1 and sys.argv[1] == "stop":
            stop()
        else:
            run("--no-browser" in sys.argv)
    except (Exception, KeyboardInterrupt) as exc:
        if isinstance(exc, pymysql.err.OperationalError):
            code = exc.args[0]
            say(f"실행 오류 · MySQL 연결({code}): 연결 설정의 사용자·비밀번호·포트와 DB 생성 권한을 확인해 주세요.")
        elif isinstance(exc, Timeout):
            say("RayTalk이 이미 시작 중이거나 실행 중입니다.")
        else:
            say("실행 오류 · " + str(exc))
        sys.exit(1)
