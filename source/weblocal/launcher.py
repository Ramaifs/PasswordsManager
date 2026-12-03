"""Serve the offline UI and broker access to a vault the user selects."""

import ctypes
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
from secrets import compare_digest, token_urlsafe
import sys
import tempfile
from threading import Event, Lock
import tkinter
from tkinter import filedialog
from urllib.parse import quote
import webbrowser

from pc.cloud import oauth_module
from pc.vault import errors_module

VaultError = errors_module().VaultError

MAX_FILE = 16 * 1024 * 1024


def choose_vault():
    window = tkinter.Tk()
    try:
        window.withdraw()
        window.attributes("-topmost", True)
        name = filedialog.askopenfilename(parent=window, title="Открыть хранилище Password Manager",
                                          filetypes=[("Password Manager", "*.pmvault")])
        return Path(name).resolve(strict=True) if name else None
    finally:
        window.destroy()


def read_vault(path):
    with path.open("rb") as stream:
        data = stream.read(MAX_FILE + 1)
    if len(data) > MAX_FILE:
        raise ValueError("Максимальный размер хранилища — 16 МиБ.")
    return data


def replace_vault(path, data, expected):
    def verify_original():
        if sha256(read_vault(path)).hexdigest() != expected:
            raise ValueError("Файл изменён другой программой. Откройте его заново.")

    verify_original()
    fd, temporary = tempfile.mkstemp(prefix=".pm-vault-", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        verify_original()
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


class DriveSession:
    def __init__(self, config_path):
        self.config_path = config_path
        self.value = None
        self.cancel = None
        self.lock = Lock()

    def load(self):
        if self.value is None:
            raise VaultError("?????????? Google Drive.")
        return self.value

    def save(self, value):
        self.value = value

    def call(self, action):
        if action == "authorize":
            with self.lock:
                if self.cancel is not None:
                    raise VaultError("??????????? Google ??? ???????????.")
                cancel = self.cancel = Event()
            try:
                oauth = oauth_module()
                value = oauth.authorize(oauth.config(self.config_path), cancel)
                with self.lock:
                    if cancel.is_set():
                        raise VaultError("??????????? Google ????????.")
                    self.save(value)
            finally:
                with self.lock:
                    self.cancel = None
        with self.lock:
            if action in {"cancel", "logout"}:
                if self.cancel is not None:
                    self.cancel.set()
                if action == "logout":
                    self.value = None
                return None
            token = oauth_module().bearer(self)
            return {"access_token": token, "expires_in": 60}


def create_server(html, picker=None, drive=None):
    token = token_urlsafe(32)
    marker = b'content="__PM_LOCAL_TOKEN__"'
    if html.count(marker) != 1:
        raise ValueError("Рядом с EXE нужна соответствующая версия WebMainLocal.html.")
    page = html.replace(marker, f'content="{token}"'.encode())
    selections = {}
    files_lock = Lock()
    picker_lock = Lock()

    class Handler(BaseHTTPRequestHandler):
        @property
        def host(self):
            return f"127.0.0.1:{self.server.server_port}"

        def reply(self, status, body=b"", mime="application/octet-stream", headers=None):
            self.send_response(status)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("X-Content-Type-Options", "nosniff")
            for key, value in (headers or {}).items():
                self.send_header(key, value)
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.headers.get("Host") != self.host or self.path != "/":
                self.reply(404)
                return
            self.reply(200, page, "text/html; charset=utf-8")

        def do_POST(self):
            if (self.headers.get("Host") != self.host
                    or self.headers.get("Origin") != f"http://{self.host}"
                    or not compare_digest(self.headers.get("X-PM-Local", "").encode(), token.encode())):
                self.reply(403)
                return
            try:
                self.dispatch()
            except (OSError, ValueError, tkinter.TclError, VaultError) as error:
                message = str(error) if isinstance(error, (ValueError, VaultError)) else "Не удалось прочитать или сохранить выбранный файл."
                self.reply(409, message.encode(), "text/plain; charset=utf-8")

        def dispatch(self):
            if self.path in {"/google/authorize", "/google/token", "/google/cancel", "/google/logout"}:
                if drive is None:
                    self.reply(503)
                    return
                result = drive.call(self.path.rsplit("/", 1)[1])
                if result is None:
                    self.reply(204)
                else:
                    self.reply(200, json.dumps(result).encode(), "application/json")
                return
            if self.path == "/file/pick":
                with picker_lock:
                    path = (picker or choose_vault)()
                if path is None:
                    self.reply(204)
                    return
                if path.suffix.lower() != ".pmvault":
                    raise ValueError("Выберите файл .pmvault.")
                data = read_vault(path)
                key = token_urlsafe(24)
                with files_lock:
                    selections[key] = path
                self.reply(200, data, headers={"X-PM-File": key, "X-PM-Name": quote(path.name)})
                return
            if self.path != "/file/save":
                self.reply(404)
                return
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= MAX_FILE:
                self.reply(413)
                return
            self.connection.settimeout(15)
            data = self.rfile.read(size)
            if len(data) != size:
                self.reply(400)
                return
            with files_lock:
                path = selections.get(self.headers.get("X-PM-File"))
                if path is None:
                    self.reply(404)
                    return
                replace_vault(path, data, self.headers.get("X-PM-Hash"))
            self.reply(204)

        def log_message(self, *_args):
            pass

    return ThreadingHTTPServer(("127.0.0.1", 0), Handler)


def main():
    html = Path(sys.executable).with_name("WebMainLocal.html").read_bytes()
    packaged = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parents[1]))
    drive = DriveSession(packaged / "pc/google-desktop.json")
    with create_server(html, drive=drive) as server:
        if not webbrowser.open(f"http://127.0.0.1:{server.server_port}/"):
            raise RuntimeError("Windows did not open the default browser.")
        server.serve_forever()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        ctypes.windll.user32.MessageBoxW(None, str(error), "Password Manager Local", 0x10)
        raise SystemExit(1)
