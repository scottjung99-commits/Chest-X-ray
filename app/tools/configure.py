import json
import os
import shutil
import sys
import tkinter as tk
from pathlib import Path
from tkinter import ttk, messagebox, filedialog
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from raytalk_runtime.settings import DEFAULTS, DATA, load_settings, atomic_json, load_secrets, save_secrets, legacy_settings
from raytalk_runtime.ollama import tags


def discover_mysql(series=None):
    value = shutil.which("mysqld")
    candidates = [value] if value else []
    for base in (os.environ.get("PROGRAMFILES", ""), os.environ.get("PROGRAMFILES(X86)", "")):
        if not base:
            continue
        found = sorted(Path(base).glob("MySQL/*/bin/mysqld.exe"), reverse=True)
        candidates.extend(str(path) for path in found)
    if series:
        preferred=next((path for path in candidates if ("MySQL Server "+series).casefold() in path.casefold()),None)
        if preferred:return preferred
    return candidates[0] if candidates else ""


def main():
    root = tk.Tk()
    root.title("RayTalk 연결 설정")
    root.geometry("660x705")
    root.minsize(620, 680)
    root.option_add("*Font", "{맑은 고딕} 10")
    try:
        cfg = load_settings()
    except Exception:
        cfg = legacy_settings() or dict(DEFAULTS)
    try:
        private = load_secrets(create=True)
    except Exception:
        messagebox.showerror("설정을 열 수 없습니다", "이 설정은 다른 Windows 계정에서 보호되어 있습니다. 새 PC에서는 배포 ZIP을 새 폴더에 풀어 설정해 주세요. 기존 암호화 키를 삭제하면 기존 기록을 읽을 수 없습니다.")
        root.destroy()
        return
    outer = ttk.Frame(root)
    outer.pack(fill="both", expand=True)
    canvas = tk.Canvas(outer, highlightthickness=0)
    scrollbar = ttk.Scrollbar(outer, orient="vertical", command=canvas.yview)
    scrollbar.pack(side="right", fill="y")
    canvas.pack(side="left", fill="both", expand=True)
    canvas.configure(yscrollcommand=scrollbar.set)
    frame = ttk.Frame(canvas, padding=24)
    window_id = canvas.create_window((0,0), window=frame, anchor="nw")
    frame.bind("<Configure>", lambda e: canvas.configure(scrollregion=canvas.bbox("all")))
    canvas.bind("<Configure>", lambda e: canvas.itemconfigure(window_id, width=e.width))
    root.bind_all("<MouseWheel>", lambda e: canvas.yview_scroll(-int(e.delta/120), "units"))
    ttk.Label(frame, text="이 PC의 실행 환경", font=("맑은 고딕", 17, "bold")).grid(row=0, column=0, columnspan=3, sticky="w", pady=(0, 8))
    ttk.Label(frame, text="MySQL과 Ollama 설치 위치를 확인해 주세요. 설정은 이 PC에만 저장됩니다.", wraplength=560).grid(row=1, column=0, columnspan=3, sticky="w", pady=(0, 18))
    variables = {k: tk.StringVar(value=str(v)) for k, v in cfg.items()}
    variables["mysql_bin"].set(cfg.get("mysql_bin") or discover_mysql(cfg.get("mysql_series")))
    password = tk.StringVar(value=private.get("mysql_password", ""))
    mode = tk.StringVar(value="RayTalk 전용 MySQL" if cfg["mysql_mode"] == "dedicated" else "설치된 MySQL에 연결")
    def entry(label, variable, row, show=None):
        ttk.Label(frame, text=label).grid(row=row, column=0, sticky="w", pady=7)
        control = ttk.Entry(frame, textvariable=variable, show=show)
        control.grid(row=row, column=1, columnspan=2, sticky="ew", pady=7)
        return control
    ttk.Label(frame, text="MySQL 사용 방식").grid(row=2, column=0, sticky="w", pady=7)
    modes = ttk.Combobox(frame, state="readonly", textvariable=mode, values=["RayTalk 전용 MySQL", "설치된 MySQL에 연결"])
    modes.grid(row=2, column=1, columnspan=2, sticky="ew")
    entry("MySQL 서버 파일", variables["mysql_bin"], 3)
    def browse():
        path = filedialog.askopenfilename(title="설치된 mysqld.exe 선택", filetypes=[("MySQL 서버", "mysqld.exe")])
        if path:
            variables["mysql_bin"].set(path)
    ttk.Button(frame, text="mysqld.exe 찾아보기", command=browse).grid(row=4, column=1, columnspan=2, sticky="e")
    entry("MySQL 포트", variables["mysql_port"], 5)
    user_entry = entry("MySQL 사용자", variables["mysql_user"], 6)
    pass_entry = entry("MySQL 비밀번호", password, 7, show="●")
    hint = ttk.Label(frame, wraplength=560)
    hint.grid(row=8, column=0, columnspan=3, sticky="w", pady=(4, 14))
    entry("사이트 포트", variables["web_port"], 9)
    ttk.Label(frame, text="Ollama 모델").grid(row=10, column=0, sticky="w", pady=7)
    models = ttk.Combobox(frame, textvariable=variables["ollama_model"], state="readonly")
    models.grid(row=10, column=1, sticky="ew")
    def refresh():
        try:
            names = tags("http://127.0.0.1:11434")
            models["values"] = [""] + names
            if variables["ollama_model"].get() not in names:
                preferred = next((n for n in names if "gemma4" in n.lower()), None) or next((n for n in names if "gemma" in n.lower()), "")
                variables["ollama_model"].set(preferred)
        except Exception:
            models["values"] = [variables["ollama_model"].get(), ""]
            messagebox.showinfo("Ollama 연결", "Ollama를 먼저 실행한 후 목록을 다시 불러와 주세요. 모델을 선택하지 않으면 노트북의 기본 설명을 사용합니다.")
    ttk.Button(frame, text="목록 새로고침", command=refresh).grid(row=10, column=2, padx=(8, 0))
    ttk.Label(frame, text="모델을 비워 두면 기본 설명을 사용합니다. 영상과 환자 식별 정보는 LLM에 보내지 않습니다.", wraplength=560).grid(row=11, column=0, columnspan=3, sticky="w", pady=(6, 15))
    def on_mode(event=None):
        dedicated = mode.get() == "RayTalk 전용 MySQL"
        user_entry.configure(state="disabled" if dedicated else "normal")
        pass_entry.configure(state="disabled" if dedicated else "normal")
        if event:
            variables["mysql_port"].set("3307" if dedicated else "3306")
            variables["mysql_user"].set("raytalk" if dedicated else "root")
        hint.configure(text="전용 방식은 설치된 MySQL 실행 파일로 별도 DB를 시작·종료합니다. 기존 MySQL 데이터는 사용하지 않습니다." if dedicated else "기존 연결은 실행 중인 MySQL 서버와 raytalk_desktop DB 생성 권한이 필요합니다. 종료 버튼은 기존 MySQL 서비스를 끄지 않습니다.")
    modes.bind("<<ComboboxSelected>>", on_mode)
    on_mode()
    entry("데이터베이스 이름", variables["mysql_database"], 12)
    def save():
        try:
            result = dict(DEFAULTS)
            result.update({k: v.get().strip() for k, v in variables.items()})
            result["mysql_mode"] = "dedicated" if mode.get() == "RayTalk 전용 MySQL" else "existing"
            for key in ("mysql_port", "web_port"):
                result[key] = int(result[key])
                if not 1024 <= result[key] <= 65535:
                    raise ValueError("포트는 1024~65535 사이여야 합니다.")
            if result["mysql_port"] == result["web_port"]:
                raise ValueError("사이트와 데이터베이스는 서로 다른 포트를 사용해야 합니다.")
            if result["mysql_mode"] == "dedicated" and not Path(result["mysql_bin"]).is_file():
                raise ValueError("mysqld.exe 위치를 선택해 주세요.")
            private["mysql_password"] = password.get()
            save_secrets(private)
            atomic_json(DATA / "settings.json", result)
            messagebox.showinfo("RayTalk", "설정을 저장했습니다. 런처에서 실행을 눌러 주세요.")
            root.destroy()
        except Exception as exc:
            messagebox.showerror("설정 확인", str(exc))
    frame.columnconfigure(1, weight=1)
    ttk.Button(frame, text="설정 저장", command=save).grid(row=13, column=0, columnspan=3, sticky="ew", pady=12)
    root.mainloop()


if __name__ == "__main__":
    main()
