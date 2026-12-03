"""Google OAuth, bounded HTTP requests and encrypted Drive transport."""

from functools import cache
from types import SimpleNamespace
from .vault import (
    crypto_module,
    errors_module,
    storage_module,
    sync_module,
    sync_state_module,
    vault_names_module,
)


@cache
def cloud_backups_module():
    """Ordering and grouping of encrypted Google Drive copies."""
    from collections import Counter
    from datetime import datetime, timezone
    import re


    def backup_time(copy):
        for value in (copy.get("modifiedAt"), copy.get("createdAt")):
            try:
                moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
                if moment.tzinfo is not None:
                    return moment.timestamp()
            except (ValueError, TypeError, AttributeError):
                pass
        match = re.search(r"-Backup-(\d{4}-\d\d-\d\d)-(\d\d:\d\d:\d\d)\.pmvault$", copy.get("name", ""))
        if match:
            try:
                return datetime.fromisoformat(match[1] + "T" + match[2]).replace(tzinfo=timezone.utc).timestamp()
            except ValueError:
                pass
        return float("-inf")


    def ordered_copies(copies):
        return sorted(copies, key=lambda copy: (-backup_time(copy), copy.get("name", ""), copy["id"]))


    def group_copies(copies, last_vault=None):
        ordered = ordered_copies(copies)
        latest = next((copy for copy in ordered if last_vault and copy.get("vaultId") == last_vault), None)
        return latest, [copy for copy in ordered if latest is None or copy["id"] != latest["id"]]


    WEEKDAYS = ("Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс")
    MONTHS = ("янв.", "февр.", "мар.", "апр.", "мая", "июн.", "июл.", "авг.", "сент.", "окт.", "нояб.", "дек.")


    def display_time(copy, seconds=False):
        stamp = backup_time(copy)
        if stamp == float("-inf"):
            return "Время неизвестно"
        date = datetime.fromtimestamp(stamp, timezone.utc)
        clock = date.strftime("%H:%M:%S" if seconds else "%H:%M")
        return f"{WEEKDAYS[date.weekday()]}, {date.day} {MONTHS[date.month - 1]} {date.year}, {clock} UTC"


    def copy_times(copies):
        minutes = {copy["id"]: backup_time(copy) // 60 for copy in copies}
        counts = Counter(minutes.values())
        return {copy["id"]: display_time(copy, counts[minutes[copy["id"]]] > 1) for copy in copies}

    return SimpleNamespace(
        copy_times=copy_times,
        display_time=display_time,
        group_copies=group_copies,
        ordered_copies=ordered_copies,
    )


@cache
def http_client_module():
    """Bounded HTTPS; HTTP failures never include request bodies or bearer tokens."""
    import json
    import urllib.error
    import urllib.request

    VaultError = errors_module().VaultError


    class HttpError(VaultError):
        def __init__(self, status=0):
            self.status = status
            super().__init__(f"Ошибка сети или Google API (код {status}). Локальные данные сохранены; повторите синхронизацию позже.")


    def request(method, url, *, headers=None, body=None, limit=5 * 1024 * 1024, cancel=None):
        if not url.startswith("https://"):
            raise HttpError()
        if cancel is not None and cancel.is_set():
            raise HttpError()
        req = urllib.request.Request(url, data=body, headers=headers or {}, method=method)
        # Do not forward Authorization to redirects, even on another HTTPS host.
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs): return None
        try:
            with urllib.request.build_opener(NoRedirect).open(req, timeout=20) as response:
                data = response.read(limit + 1)
                if len(data) > limit:
                    raise HttpError()
                return data
        except urllib.error.HTTPError as error:
            status = error.code
            error.close()
            raise HttpError(status) from None
        except (OSError, ValueError, urllib.error.URLError):
            raise HttpError() from None


    def json_request(method, url, **kwargs):
        parse = crypto_module().parse
        data = request(method, url, **kwargs)
        result = parse(data)
        if not isinstance(result, dict):
            raise HttpError()
        return result

    return SimpleNamespace(
        HttpError=HttpError,
        json_request=json_request,
        request=request,
    )


@cache
def oauth_module():
    """Desktop OAuth: system browser, PKCE-S256, state, loopback-only callback."""
    import base64
    import hashlib
    from http.server import BaseHTTPRequestHandler, HTTPServer
    import secrets
    import time
    import urllib.parse
    import webbrowser

    canonical = crypto_module().canonical
    parse = crypto_module().parse
    VaultError = errors_module().VaultError
    json_request = http_client_module().json_request
    HttpError = http_client_module().HttpError
    read_bounded = storage_module().read_bounded

    SCOPE = "https://www.googleapis.com/auth/drive.file"
    AUTH = "https://accounts.google.com/o/oauth2/v2/auth"
    # Google-generated Desktop JSON still uses this official legacy discovery URL.
    # Actual authorization always uses AUTH above, never a URL supplied by the file.
    CONFIG_AUTH_URIS = {AUTH, "https://accounts.google.com/o/oauth2/auth"}
    TOKEN = "https://oauth2.googleapis.com/token"


    def config(path):
        try:
            value = parse(read_bounded(path, 65536))["installed"]
            client_id, client_secret = value["client_id"], value["client_secret"]
            if not isinstance(client_id, str) or not client_id.endswith(".apps.googleusercontent.com") or not isinstance(client_secret, str) or not client_secret or len(client_secret) > 1024:
                raise ValueError()
            if value.get("auth_uri") not in CONFIG_AUTH_URIS or value.get("token_uri") != TOKEN:
                raise ValueError()
            return {"client_id": client_id, "client_secret": client_secret}
        except (KeyError, TypeError, ValueError):
            raise VaultError("Нужен JSON OAuth-клиента Google типа Desktop app с официальными адресами Google.") from None


    def verifier_pair():
        verifier = secrets.token_urlsafe(48)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).decode().rstrip("=")
        return verifier, challenge


    def exchange_code(client, code, verifier, redirect, *, request=json_request):
        payload = {**client, "code": code, "code_verifier": verifier, "redirect_uri": redirect, "grant_type": "authorization_code"}
        token = request("POST", TOKEN, headers={"Content-Type": "application/x-www-form-urlencoded"},
                        body=urllib.parse.urlencode(payload).encode(), limit=65536)
        validate_token(token)
        if not token.get("refresh_token"):
            raise VaultError("Google не выдал токен для автономного доступа. Повторите подключение.")
        return {**client, "refresh_token": token["refresh_token"], "access_token": token["access_token"],
                "expires_at": time.time() + int(token.get("expires_in", 3600)) - 60, "folder": None}


    def validate_token(token):
        if not isinstance(token.get("access_token"), str) or not token["access_token"] or token.get("token_type", "Bearer").lower() != "bearer":
            raise VaultError("Google не подтвердил подключение.")
        if "scope" in token and SCOPE not in token["scope"].split():
            raise VaultError("Не предоставлен доступ к файлам приложения Google Drive.")


    def authorize(client, cancel, *, browser=webbrowser.open, request=json_request):
        verifier, challenge = verifier_pair()
        state = secrets.token_urlsafe(32)
        result = {}
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args): pass
            def do_GET(self):
                parsed = urllib.parse.urlsplit(self.path)
                params = urllib.parse.parse_qs(parsed.query, strict_parsing=False)
                valid = (parsed.path == "/callback" and params.get("state") == [state]
                         and self.headers.get("Host") == f"127.0.0.1:{self.server.server_port}")
                if not valid:
                    self.send_response(400)
                    self.end_headers()
                    return
                if len(params.get("code", [])) == 1 and not params.get("error"):
                    result["code"] = params["code"][0]
                else:
                    result["denied"] = True
                message = "Можно закрыть эту вкладку и вернуться в приложение.".encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(message)))
                self.end_headers()
                self.wfile.write(message)
        class LocalServer(HTTPServer):
            def get_request(self):
                sock, address = super().get_request()
                sock.settimeout(1)
                return sock, address
        with LocalServer(("127.0.0.1", 0), Handler) as server:
            server.timeout = 0.3
            redirect = f"http://127.0.0.1:{server.server_port}/callback"
            url = AUTH + "?" + urllib.parse.urlencode({"client_id": client["client_id"], "redirect_uri": redirect,
                "response_type": "code", "scope": SCOPE, "state": state, "code_challenge": challenge,
                "code_challenge_method": "S256", "access_type": "offline", "prompt": "consent"})
            if not browser(url):
                raise VaultError("Не удалось открыть системный браузер.")
            deadline = time.monotonic() + 180
            while not result and not cancel.is_set() and time.monotonic() < deadline:
                server.handle_request()
        if cancel.is_set() or not result.get("code"):
            raise VaultError("Подключение Google отменено или время ожидания истекло.")
        return exchange_code(client, result["code"], verifier, redirect, request=request)


    def bearer(connection, *, request=json_request):
        value = connection.load()
        if value.get("expires_at", 0) <= time.time():
            payload = {"client_id": value["client_id"], "client_secret": value["client_secret"],
                       "refresh_token": value["refresh_token"], "grant_type": "refresh_token"}
            try:
                token = request("POST", TOKEN, headers={"Content-Type": "application/x-www-form-urlencoded"},
                                body=urllib.parse.urlencode(payload).encode(), limit=65536)
            except HttpError as error:
                if error.status in (400, 401):
                    raise VaultError("Google отклонил продление доступа. Подключите Google заново: Google Drive → Отключить Google → Подключить Google. Локальное хранилище и облачные файлы сохраняются.") from None
                raise
            validate_token(token)
            value["access_token"] = token["access_token"]
            value["expires_at"] = time.time() + int(token.get("expires_in", 3600)) - 60
            connection.save(value)
        return value["access_token"]

    return SimpleNamespace(
        authorize=authorize,
        bearer=bearer,
        config=config,
    )


@cache
def drive_module():
    """Drive v3 immutable objects. Object ID binding excludes user-created copies."""
    import hashlib
    import re
    import uuid
    import urllib.parse

    http_client = http_client_module()
    canonical = crypto_module().canonical
    parse = crypto_module().parse
    checked_envelope = crypto_module().checked_envelope
    backup_name = vault_names_module().backup_name
    ordered_copies = cloud_backups_module().ordered_copies
    bearer = oauth_module().bearer
    SyncError = sync_module().SyncError
    MAX_CLOUD = sync_module().MAX_CLOUD
    MAX_VERSIONS = sync_module().MAX_VERSIONS

    API = "https://www.googleapis.com/drive/v3/files"
    UPLOAD = "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart"
    APP = "personal-password-manager-v1"
    FOLDER_MIME = "application/vnd.google-apps.folder"


    class FolderMissing(SyncError):
        def __init__(self):
            super().__init__("Папка приложения удалена или недоступна. Локальные данные сохранены. Для повторной загрузки подтвердите создание папки в настройках Google.")


    def file_id(value):
        if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", value):
            raise SyncError("Google вернул некорректные метаданные файла.")
        return value


    class DriveTransport:
        def __init__(self, connection, cancel, *, request=http_client.request):
            self.connection, self.cancel, self.request = connection, cancel, request
            self.objects = {}
            self.vault_id = None
            self.vault_name = "Main"

        def _call(self, method, url, *, body=None, headers=None, json=True, limit=5 * 1024 * 1024):
            if self.cancel.is_set():
                raise SyncError("Синхронизация приостановлена.")
            for attempt in range(2):
                token = bearer(self.connection)
                try:
                    result = self.request(method, url, headers={**(headers or {}), "Authorization": f"Bearer {token}"},
                                          body=body, limit=limit, cancel=self.cancel)
                    break
                except http_client.HttpError as error:
                    if error.status != 401 or attempt:
                        raise
                    value = self.connection.load()
                    value["expires_at"] = 0
                    self.connection.save(value)
            if self.cancel.is_set():
                raise SyncError("Синхронизация приостановлена.")
            if not json:
                return result
            value = parse(result)
            if not isinstance(value, dict):
                raise SyncError("Некорректный ответ Google Drive.")
            return value

        def _list(self, query):
            page, files = None, []
            tokens = set()
            for _ in range(100):
                params = {"q": query, "pageSize": "1000", "fields": "nextPageToken,incompleteSearch,files(id,name,mimeType,appProperties,size,md5Checksum,parents,modifiedTime,createdTime)"}
                if page: params["pageToken"] = page
                result = self._call("GET", API + "?" + urllib.parse.urlencode(params), limit=2 * 1024 * 1024)
                if result.get("incompleteSearch") or not isinstance(result.get("files"), list):
                    raise SyncError("Google не подтвердил полное чтение списка версий.")
                files.extend(result["files"])
                if len(files) > MAX_VERSIONS * 2:
                    raise SyncError("Облачная история слишком велика для безопасной обработки.")
                page = result.get("nextPageToken")
                if not page: return files
                if not isinstance(page, str) or page in tokens:
                    raise SyncError("Некорректное продолжение списка Google Drive.")
                tokens.add(page)
            raise SyncError("Список Google Drive не был прочитан полностью.")

        def _generate_id(self):
            result = self._call("GET", API + "/generateIds?count=1&space=drive&type=files")
            ids = result.get("ids")
            if not isinstance(ids, list) or len(ids) != 1:
                raise SyncError("Google не выдал идентификатор файла.")
            return file_id(ids[0])

        def folders(self, *, recreate=False):
            query = f"trashed = false and mimeType = '{FOLDER_MIME}' and appProperties has {{ key='pm_app' and value='{APP}' }}"
            found = self._list(query)
            ids = sorted(file_id(f["id"]) for f in found if self._owned(f) and f.get("mimeType") == FOLDER_MIME)
            value = self.connection.load()
            pinned = value.get("folder")
            if pinned and pinned not in ids and not recreate:
                raise FolderMissing()
            if not ids:
                identity = self._generate_id()
                metadata = {"id": identity, "name": "Менеджер паролей", "mimeType": FOLDER_MIME,
                            "appProperties": {"pm_app": APP, "pm_object": identity}}
                result = self._call("POST", API + "?fields=id", body=canonical(metadata), headers={"Content-Type": "application/json"})
                if result.get("id") != identity:
                    raise SyncError("Google не подтвердил создание папки.")
                ids = [identity]
            if value.get("folder") != ids[0]:
                value["folder"] = ids[0]
                self.connection.save(value)
            return ids

        @staticmethod
        def _owned(metadata):
            props = metadata.get("appProperties", {})
            return isinstance(props, dict) and props.get("pm_app") == APP and props.get("pm_object") == metadata.get("id")

        def fetch(self):
            folders = self.folders()
            remote, objects = {}, {}
            total = 0
            for folder in folders:
                query = f"trashed = false and '{folder}' in parents and appProperties has {{ key='pm_app' and value='{APP}' }}"
                for metadata in self._list(query):
                    if not self._owned(metadata):
                        continue
                    version = metadata["appProperties"].get("pm_version")
                    if not isinstance(version, str): continue
                    try:
                        if str(uuid.UUID(version)) != version: raise ValueError()
                    except ValueError:
                        raise SyncError("Некорректная версия в папке приложения.") from None
                    if self.vault_id and metadata["appProperties"].get("pm_vault") not in (None, self.vault_id):
                        continue
                    identity = file_id(metadata["id"])
                    try:
                        size = int(metadata.get("size", -1))
                    except (ValueError, TypeError):
                        size = -1
                    if not 0 < size <= MAX_CLOUD:
                        raise SyncError("Недопустимый размер облачной версии.")
                    total += size
                    if total > 64 * 1024 * 1024 or len(remote) >= MAX_VERSIONS:
                        raise SyncError("Облачная история превышает безопасный предел загрузки.")
                    blob = self._call("GET", API + f"/{identity}?alt=media", json=False, limit=MAX_CLOUD)
                    if len(blob) != size or (metadata.get("md5Checksum") and hashlib.md5(blob).hexdigest() != metadata["md5Checksum"]):
                        raise SyncError("Google не подтвердил целостность передачи файла.")
                    if self.vault_id and checked_envelope(blob)["header"]["vault_id"] != self.vault_id:
                        continue
                    if version in remote and remote[version] != blob:
                        raise SyncError("Обнаружены разные файлы с одним идентификатором версии.")
                    remote[version] = blob
                    objects.setdefault(version, []).append(identity)
            self.objects = objects
            return remote

        def checkpoints(self):
            copies = []
            for folder in self.folders():
                query = f"trashed = false and '{folder}' in parents and appProperties has {{ key='pm_app' and value='{APP}' }}"
                for metadata in self._list(query):
                    if not self._owned(metadata):
                        continue
                    props = metadata["appProperties"]
                    version = props.get("pm_version")
                    if not version and props.get("pm_checkpoint") != "1":
                        continue
                    if version:
                        identifier = sync_state_module().identifier
                        identifier(version)
                    try:
                        size = int(metadata.get("size", -1))
                    except (ValueError, TypeError):
                        size = -1
                    if not 0 < size <= 16 * 1024 * 1024:
                        raise SyncError("Недопустимый размер копии Drive.")
                    name = metadata.get("name", "")
                    match = re.fullmatch(r"(.+)-Backup-\d{4}-\d\d-\d\d-\d\d:\d\d:\d\d\.pmvault", name)
                    copies.append({"id": file_id(metadata["id"]), "name": name,
                        "vaultName": match[1] if match else None, "vaultId": props.get("pm_vault"),
                        "size": size, "version": version, "modifiedAt": metadata.get("modifiedTime", ""),
                        "createdAt": metadata.get("createdTime", ""), "md5Checksum": metadata.get("md5Checksum")})
            return ordered_copies(copies)

        def read_checkpoint(self, copy):
            blob = self._call("GET", API + "/" + file_id(copy["id"]) + "?alt=media", json=False, limit=16 * 1024 * 1024)
            if len(blob) != copy["size"] or (copy.get("md5Checksum") and hashlib.md5(blob).hexdigest() != copy["md5Checksum"]):
                raise SyncError("Google не подтвердил целостность копии.")
            envelope = checked_envelope(blob)
            if copy.get("vaultId") and envelope["header"]["vault_id"] != copy["vaultId"]:
                raise SyncError("Хранилище в копии не совпадает с выбранным.")
            return blob

        def publish(self, version, blob):
            if str(uuid.UUID(version)) != version or not 0 < len(blob) <= MAX_CLOUD:
                raise SyncError("Некорректная публикация.")
            existing = self.fetch()
            if version in existing:
                if existing[version] != blob:
                    raise SyncError("Облачная версия не совпадает с очередью.")
                return existing[version]
            identity = self._generate_id()
            folder = self.connection.load()["folder"]
            metadata = {"id": identity, "name": backup_name(self.vault_name), "parents": [folder],
                        "mimeType": "application/octet-stream", "appProperties": {"pm_app": APP, "pm_object": identity, "pm_version": version, **({"pm_vault": self.vault_id} if self.vault_id else {})}}
            boundary = "pm_" + uuid.uuid4().hex
            body = (f"--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n".encode() + canonical(metadata)
                    + f"\r\n--{boundary}\r\nContent-Type: application/octet-stream\r\n\r\n".encode() + blob + f"\r\n--{boundary}--\r\n".encode())
            result = self._call("POST", UPLOAD + "&fields=id", body=body, headers={"Content-Type": f"multipart/related; boundary={boundary}"})
            if result.get("id") != identity:
                raise SyncError("Публикация не подтверждена Google Drive.")
            # A create response alone does not acknowledge bytes; read them back.
            confirmed = self._call("GET", API + f"/{identity}?alt=media", json=False, limit=MAX_CLOUD)
            if confirmed != blob:
                raise SyncError("Опубликованные данные не совпадают с локальной очередью.")
            return confirmed

        def delete(self, version):
            # Only IDs from the complete validated owned-object listing can be removed.
            for identity in self.objects.get(version, []):
                try:
                    self._call("DELETE", API + "/" + file_id(identity), json=False)
                except http_client.HttpError as error:
                    if error.status != 404:
                        raise

        def delete_cloud(self):
            # Explicit user action; remove only owned version objects, never whole folders/manual copies.
            remote = self.fetch()
            for version in remote: self.delete(version)

    return SimpleNamespace(
        DriveTransport=DriveTransport,
        FolderMissing=FolderMissing,
    )
