"""Encrypted vaults, local storage, records and offline merge rules."""

from functools import cache
from types import SimpleNamespace


@cache
def errors_module():
    class VaultError(Exception):
        """Safe, user-facing error; never include input or secrets."""


    class InvalidVault(VaultError):
        def __init__(self):
            super().__init__("Неверный секрет или повреждённое хранилище.")


    class StorageError(VaultError):
        def __init__(self):
            super().__init__("Не удалось сохранить данные. Последнее подтверждённое состояние сохранено.")

    return SimpleNamespace(
        InvalidVault=InvalidVault,
        StorageError=StorageError,
        VaultError=VaultError,
    )


@cache
def crypto_module():
    """Version 1 envelope: strict limits, authenticated header and two DEK wrappers."""
    import base64
    import binascii
    import json
    import secrets
    import uuid
    from dataclasses import dataclass, field

    from argon2.low_level import Type, hash_secret_raw
    from cryptography.exceptions import InvalidTag
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    InvalidVault = errors_module().InvalidVault
    VaultError = errors_module().VaultError

    MAX_FILE = 16 * 1024 * 1024
    MIN_MASTER_PASSWORD = 8
    MAX_MASTER_PASSWORD = 128
    KDF = {"name": "argon2id", "memory": 65536, "time": 3, "parallelism": 4}


    def canonical(value) -> bytes:
        return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")


    def _pairs(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise InvalidVault()
            result[key] = value
        return result


    def parse(data: bytes):
        if len(data) > MAX_FILE:
            raise InvalidVault()
        try:
            return json.loads(data, object_pairs_hook=_pairs, parse_constant=lambda _: (_ for _ in ()).throw(InvalidVault()))
        except (ValueError, UnicodeError, RecursionError):
            raise InvalidVault() from None


    def b64(value: bytes) -> str:
        return base64.b64encode(value).decode("ascii")


    def unb64(value, size=None) -> bytes:
        try:
            if not isinstance(value, str):
                raise InvalidVault()
            result = base64.b64decode(value, validate=True)
            if size is not None and len(result) != size:
                raise InvalidVault()
            return result
        except (ValueError, binascii.Error):
            raise InvalidVault() from None


    def validate_password(password: str):
        if not isinstance(password, str) or not MIN_MASTER_PASSWORD <= len(password) <= MAX_MASTER_PASSWORD:
            raise VaultError(f"Мастер-пароль должен содержать от {MIN_MASTER_PASSWORD} до {MAX_MASTER_PASSWORD} символов.")


    def derive(password: str, salt: bytes) -> bytes:
        validate_password(password)
        return hash_secret_raw(password.encode("utf-8"), salt, time_cost=3,
                               memory_cost=65536, parallelism=4, hash_len=32, type=Type.ID, version=19)


    def recovery_secret() -> str:
        return base64.b32encode(secrets.token_bytes(32)).decode("ascii").rstrip("=")


    def recovery_bytes(secret: str) -> bytes:
        try:
            if not isinstance(secret, str) or len(secret) != 52:
                raise InvalidVault()
            raw = base64.b32decode(secret.upper() + "====")
            if len(raw) != 32 or base64.b32encode(raw).decode().rstrip("=") != secret.upper():
                raise InvalidVault()
            return raw
        except (ValueError, binascii.Error):
            raise InvalidVault() from None


    def seal(key: bytes, plaintext: bytes, aad: bytes) -> dict:
        nonce = secrets.token_bytes(12)
        return {"nonce": b64(nonce), "ciphertext": b64(AESGCM(key).encrypt(nonce, plaintext, aad))}


    def unseal(key, box, aad):
        if not isinstance(box, dict) or set(box) != {"nonce", "ciphertext"}:
            raise InvalidVault()
        try:
            return AESGCM(key).decrypt(unb64(box["nonce"], 12), unb64(box["ciphertext"]), aad)
        except (InvalidTag, ValueError):
            raise InvalidVault() from None


    @dataclass(repr=False)
    class Access:
        header: dict
        key: bytes = field(repr=False)

        @classmethod
        def create(cls, password: str, recovery: str | None = None, vault_id: str | None = None, epoch: int = 1):
            recovery = recovery or recovery_secret()
            salt = secrets.token_bytes(16)
            key = secrets.token_bytes(32)
            base = {"format": "PMVAULT", "version": 1, "vault_id": vault_id or str(uuid.uuid4()),
                    "epoch": epoch, "kdf": dict(KDF), "salt": b64(salt)}
            aad = canonical(base)
            return cls({**base, "master": seal(derive(password, salt), key, aad + b"/master"),
                        "recovery": seal(recovery_bytes(recovery), key, aad + b"/recovery")}, key), recovery

        def encode(self, document: dict) -> bytes:
            data = canonical({"header": self.header, "payload": seal(self.key, canonical(document), canonical(self.header))})
            if len(data) > MAX_FILE:
                raise VaultError("Хранилище превышает допустимый размер 16 МиБ.")
            return data

        def decode(self, data: bytes) -> dict:
            envelope = checked_envelope(data)
            if envelope["header"] != self.header:
                raise InvalidVault()
            doc = parse(unseal(self.key, envelope["payload"], canonical(self.header)))
            if not isinstance(doc, dict):
                raise InvalidVault()
            return doc

        def change_password(self, password: str):
            salt = secrets.token_bytes(16)
            base = {k: v for k, v in self.header.items() if k not in ("master", "recovery")}
            base["salt"] = b64(salt)
            # Recovery wrapper authenticates the original base, so preserve its base explicitly.
            recovery_box = self.header["recovery"]
            recovery_base = self.header.get("recovery_base") or {k: v for k, v in self.header.items() if k not in ("master", "recovery", "recovery_base")}
            base.pop("recovery_base", None)
            return Access({**base, "recovery_base": recovery_base, "recovery": recovery_box,
                           "master": seal(derive(password, salt), self.key, canonical(base) + b"/master")}, self.key)


    def checked_envelope(data: bytes) -> dict:
        obj = parse(data)
        if not isinstance(obj, dict) or set(obj) != {"header", "payload"}:
            raise InvalidVault()
        h = obj["header"]
        required = {"format", "version", "vault_id", "epoch", "kdf", "salt", "master", "recovery"}
        if not isinstance(h, dict) or set(h) not in (required, required | {"recovery_base"}):
            raise InvalidVault()
        if h["format"] != "PMVAULT" or type(h["version"]) is not int or h["version"] != 1 or h["kdf"] != KDF:
            raise InvalidVault()
        if type(h["epoch"]) is not int or not 1 <= h["epoch"] <= 2**31:
            raise InvalidVault()
        try:
            if str(uuid.UUID(h["vault_id"])) != h["vault_id"]:
                raise InvalidVault()
        except (ValueError, TypeError, AttributeError):
            raise InvalidVault() from None
        unb64(h["salt"], 16)
        return obj


    def unlock(data: bytes, secret: str, *, recovery=False) -> tuple[Access, dict]:
        obj = checked_envelope(data)
        h = obj["header"]
        base = {k: v for k, v in h.items() if k not in ("master", "recovery", "recovery_base")}
        if recovery:
            key = unseal(recovery_bytes(secret), h["recovery"], canonical(h.get("recovery_base", base)) + b"/recovery")
        else:
            key = unseal(derive(secret, unb64(h["salt"], 16)), h["master"], canonical(base) + b"/master")
        if len(key) != 32:
            raise InvalidVault()
        access = Access(h, key)
        return access, access.decode(data)

    return SimpleNamespace(
        Access=Access,
        MAX_FILE=MAX_FILE,
        MAX_MASTER_PASSWORD=MAX_MASTER_PASSWORD,
        MIN_MASTER_PASSWORD=MIN_MASTER_PASSWORD,
        b64=b64,
        canonical=canonical,
        checked_envelope=checked_envelope,
        parse=parse,
        recovery_secret=recovery_secret,
        unb64=unb64,
        unlock=unlock,
        validate_password=validate_password,
    )


@cache
def generator_module():
    from dataclasses import dataclass
    import secrets
    import string

    VaultError = errors_module().VaultError


    @dataclass(frozen=True)
    class GeneratorOptions:
        length: int = 20
        count: int = 1
        lower: bool = True
        upper: bool = True
        digits: bool = True
        symbols: bool = True
        exclude_similar: bool = False


    def generate(options: GeneratorOptions = GeneratorOptions()) -> list[str]:
        if type(options.length) is not int or not 8 <= options.length <= 128:
            raise VaultError("Длина должна быть от 8 до 128.")
        if type(options.count) is not int or not 1 <= options.count <= 100:
            raise VaultError("Количество должно быть от 1 до 100.")
        groups = [chars for enabled, chars in (
            (options.lower, string.ascii_lowercase), (options.upper, string.ascii_uppercase),
            (options.digits, string.digits), (options.symbols, "!@#$%^&*()-_=+[]{};:,.?/")
        ) if enabled]
        if options.exclude_similar:
            groups = ["".join(c for c in group if c not in "Il1O0o|") for group in groups]
        if not groups or not all(groups):
            raise VaultError("Выберите хотя бы одну непустую группу символов.")
        alphabet = "".join(groups)
        result = []
        for _ in range(options.count):
            # Rejection sampling preserves the uniform distribution conditional on all groups.
            while True:
                password = "".join(secrets.choice(alphabet) for _ in range(options.length))
                if all(any(c in group for c in password) for group in groups):
                    result.append(password)
                    break
        return result

    return SimpleNamespace(
        GeneratorOptions=GeneratorOptions,
        generate=generate,
    )


@cache
def importer_module():
    """All-or-nothing legacy preview; errors contain neither field names nor values."""
    parse = crypto_module().parse
    MAX_FILE = crypto_module().MAX_FILE
    VaultError = errors_module().VaultError
    InvalidVault = errors_module().InvalidVault

    MAPPING = {"Username": "username", "Email": "email", "Phone": "phone", "Password": "password"}


    def preview_legacy(data: bytes) -> list[dict]:
        try:
            if len(data) > MAX_FILE:
                raise InvalidVault()
            root = parse(data)
            if not isinstance(root, dict) or not root:
                raise InvalidVault()
            rows = []
            for platform, accounts in root.items():
                if not isinstance(platform, str) or not platform.strip() or not isinstance(accounts, list) or not accounts:
                    raise InvalidVault()
                for account in accounts:
                    if not isinstance(account, dict) or set(account) - MAPPING.keys():
                        raise InvalidVault()
                    if any(not isinstance(v, str) for v in account.values()):
                        raise InvalidVault()
                    rows.append({"title": platform, **{new: account.get(old, "") for old, new in MAPPING.items()},
                                 "site": "", "note": "", "category": None})
            return rows
        except InvalidVault:
            raise VaultError("Импорт отменён: неверная схема, повторяющиеся ключи или неизвестные поля. Источник не изменён.") from None

    return SimpleNamespace(
        preview_legacy=preview_legacy,
    )


@cache
def model_module():
    """Pure domain operations. Deletions retain permanent IDs for future sync."""
    from copy import deepcopy
    from datetime import datetime, timezone, timedelta
    import uuid
    import re

    VaultError = errors_module().VaultError
    InvalidVault = errors_module().InvalidVault

    FIELDS = ("title", "site", "username", "email", "phone", "password", "second_password", "old_passwords", "note")
    OPTIONAL_FIELDS = {"second_password", "old_passwords"}
    SECRET_FIELDS = {"password", *OPTIONAL_FIELDS}
    SUGGESTION_FIELDS = ("email", "phone", "username", "site")
    EXTRA_FIELDS = (*SUGGESTION_FIELDS, "password", "second_password")
    CREDENTIAL_FIELDS = (*SUGGESTION_FIELDS, "password", "second_password", "old_passwords")
    SPACE_MESSAGE = "Знак пробела запрещено писать в записях (доступно только через продвинутые настройки)"
    FIELD_NAMES = dict(title="название", site="сайт", username="логин", email="почта", phone="телефон",
                       password="пароль", second_password="второй пароль", old_passwords="старые пароли",
                       note="заметка", category="категория", color="цвет", entry_type="тип записи",
                       allow_spaces="разрешение пробелов")


    def valid_additional(value):
        return (isinstance(value, dict) and not set(value) - set(EXTRA_FIELDS)
                and all(isinstance(items, list) and len(items) <= 100
                        and all(isinstance(item, str) and len(item) <= 100_000 for item in items)
                        for items in value.values()))


    def additional_fields(record):
        """Project legacy secrets without modifying immutable sync register values."""
        result = deepcopy(record.get("additional_fields", {}))
        if record.get("old_passwords"):
            # A legacy value may contain punctuation or newlines belonging to the secret.
            result.setdefault("password", []).insert(0, record["old_passwords"])
        return result


    def migrate_old_passwords(doc):
        for record in [*doc["entries"].values(), *doc["drafts"].values()]:
            if record.get("old_passwords"):
                record["additional_fields"] = additional_fields(record)
                record["old_passwords"] = ""


    def display_fields(record, labels):
        extra = additional_fields(record)
        for key, label in labels.items():
            yield key, label, record.get(key, "")
            for index, value in enumerate(extra.get(key, []), 2):
                yield key, f"{label} №{index}", value


    def paste_passwords(doc, text):
        passwords = [line for line in re.split(r"\r\n|[\r\n]", text) if line]
        if not passwords:
            raise VaultError("В буфере обмена нет паролей.")
        if len(passwords) > 1000 or any(len(value) > 100_000 for value in passwords):
            raise VaultError("Можно вставить до 1000 паролей, каждый до 100000 символов.")
        numbers = [int(note) for record in doc["entries"].values() if record.get("entry_type") == "password" and not record["deleted_at"]
                   if (note := record["note"].strip()).isascii() and note.isdigit() and len(note) <= 15]
        start = max(numbers, default=0) + 1
        return [save_entry(doc, {"entry_type": "password", "password": value, "note": str(index)}) for index, value in enumerate(passwords, start)]


    def bulk_edit(doc, entry_ids, field, value):
        ids = list(dict.fromkeys(entry_ids))
        if not ids or any(eid not in doc["entries"] for eid in ids):
            raise VaultError("Выберите существующие записи.")
        if field == "category":
            if value is not None and value not in doc["categories"]:
                raise VaultError("Категория не найдена.")
        elif field == "color":
            if value is not None and (not isinstance(value, str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", value)):
                raise VaultError("Некорректный цвет записи.")
        else:
            raise VaultError("Неизвестное свойство записи.")
        timestamp = now()
        for eid in ids:
            entry = doc["entries"][eid]
            if field == "color" and value is None:
                entry.pop("color", None)
            else:
                entry[field] = value
            entry["updated_at"] = timestamp


    def suggestion_sources(doc, field):
        if field not in SUGGESTION_FIELDS:
            return {}
        hidden = set(doc["settings"].get("entry_input", {}).get("hidden", {}).get(field, []))
        values = {}
        for entry in doc["entries"].values():
            for value in [entry[field], *additional_fields(entry).get(field, [])]:
                key = value.lower()
                if not entry["deleted_at"] and value and not value[-1].isspace() and key not in hidden:
                    values.setdefault(key, (value, entry))
        return {value: entry for value, entry in sorted(values.values(), key=lambda item: item[0].casefold())}


    def suggestions(doc, field):
        return list(suggestion_sources(doc, field))


    def hide_suggestion(doc, field, value):
        hidden = doc["settings"].setdefault("entry_input", {}).setdefault("hidden", {}).setdefault(field, [])
        if value.lower() not in hidden:
            if len(hidden) >= 1000:
                raise VaultError("Список скрытых подсказок для этого поля заполнен.")
            hidden.append(value.lower())


    def space_fields(record, fields=CREDENTIAL_FIELDS):
        if record.get("allow_spaces"):
            return []
        extra = record.get("additional_fields", {})
        return [key for key in fields
                if any(char.isspace() for value in (record.get(key, ""), *extra.get(key, [])) for char in value)]


    def space_problems(doc):
        return [(key, entry["title"], fields) for key, entry in doc["entries"].items()
                if (fields := space_fields(entry, SUGGESTION_FIELDS))]


    def repair_spaces(doc):
        def clean(value):
            return "".join(char for char in value if not char.isspace())
        for key, _, fields in space_problems(doc):
            entry = doc["entries"][key]
            for field in fields:
                if field in entry:
                    entry[field] = clean(entry[field])
                if field in entry.get("additional_fields", {}):
                    entry["additional_fields"][field] = [clean(value) for value in entry["additional_fields"][field]]
            entry["updated_at"] = now()


    def valid_fields(record, extra):
        """Accept legacy records without changing immutable causal register values."""
        required = (set(FIELDS) - OPTIONAL_FIELDS) | set(extra)
        return (isinstance(record, dict) and required <= set(record) <= required | OPTIONAL_FIELDS | {"entry_type", "additional_fields", "color", "allow_spaces"}
                and ("allow_spaces" not in record or type(record["allow_spaces"]) is bool)
                and ("color" not in record or (isinstance(record["color"], str) and bool(re.fullmatch(r"#[0-9a-fA-F]{6}", record["color"]))))
                and valid_additional(record.get("additional_fields", {}))
                and record.get("entry_type", "account") in ("account", "password")
                and all(isinstance(record.get(f, ""), str) and len(record.get(f, "")) <= 100_000 for f in FIELDS)
                and (record.get("entry_type") != "password" or
                     (not any(record.get("additional_fields", {}).values()) and not any(record.get(f, "") for f in FIELDS if f not in ("title", "password", "note"))
                      and ("id" not in extra or bool(record["password"])))))


    def password_title(note):
        return next((line.strip()[:80] for line in note.splitlines() if line.strip()), "Пароль")


    def now():
        return datetime.now(timezone.utc).isoformat()


    def new_document():
        return {"schema": 1, "entries": {}, "categories": {}, "category_parents": {}, "tombstones": {}, "drafts": {},
                "settings": {"theme": "system", "lock_minutes": 30}, "revision": 0, "sync": None}


    def validate(document):
        try:
            if isinstance(document, dict) and "sync" not in document:
                document["sync"] = None  # Backward-compatible local 0.1 documents.
            if isinstance(document, dict) and "category_parents" not in document:
                document["category_parents"] = {}
            if not isinstance(document, dict) or set(document) != set(new_document()) or type(document["schema"]) is not int or document["schema"] != 1:
                raise InvalidVault()
            if type(document["revision"]) is not int or document["revision"] < 0:
                raise InvalidVault()
            for key in ("entries", "categories", "tombstones", "drafts", "settings"):
                if not isinstance(document[key], dict):
                    raise InvalidVault()
            for cid, name in document["categories"].items():
                if str(uuid.UUID(cid)) != cid or not isinstance(name, str) or not name.strip() or len(name) > 256:
                    raise InvalidVault()
            parents = document["category_parents"]
            if not isinstance(parents, dict):
                raise InvalidVault()
            for cid, parent in parents.items():
                if cid not in document["categories"] or parent not in document["categories"]:
                    raise InvalidVault()
                visited = {cid}
                while parent is not None:
                    if parent in visited:
                        raise InvalidVault()
                    visited.add(parent)
                    parent = parents.get(parent)
            for eid, record in document["entries"].items():
                if str(uuid.UUID(eid)) != eid or not isinstance(record, dict):
                    raise InvalidVault()
                if not valid_fields(record, {"id", "category", "deleted_at", "updated_at"}) or record["id"] != eid:
                    raise InvalidVault()
                if not record["title"].strip():
                    raise InvalidVault()
                if record["category"] is not None and record["category"] not in document["categories"]:
                    raise InvalidVault()
                for f in ("updated_at", "deleted_at"):
                    if record[f] is not None and datetime.fromisoformat(record[f]).tzinfo is None:
                        raise InvalidVault()
            if document["entries"].keys() & document["tombstones"].keys():
                raise InvalidVault()
            for eid, timestamp in document["tombstones"].items():
                if str(uuid.UUID(eid)) != eid or datetime.fromisoformat(timestamp).tzinfo is None:
                    raise InvalidVault()
            settings = document["settings"]
            if set(settings) - {"theme", "accent_color", "lock_minutes", "generator", "sync_minutes", "category_colors", "check_updates", "vault_name", "entry_input"}:
                raise InvalidVault()
            if "accent_color" in settings and (not isinstance(settings["accent_color"], str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", settings["accent_color"])):
                raise InvalidVault()
            if "vault_name" in settings:
                validate_name = vault_names_module().validate_name
                try:
                    validate_name(settings["vault_name"])
                except VaultError:
                    raise InvalidVault() from None
            if "check_updates" in settings and type(settings["check_updates"]) is not bool:
                raise InvalidVault()
            input_settings = settings.get("entry_input", {})
            if not isinstance(input_settings, dict) or set(input_settings) - {"check", "hidden"} or type(input_settings.get("check", True)) is not bool:
                raise InvalidVault()
            hidden = input_settings.get("hidden", {})
            if not isinstance(hidden, dict) or set(hidden) - set(SUGGESTION_FIELDS) or any(
                not isinstance(items, list) or len(items) > 1000 or any(not isinstance(item, str) or len(item) > 100_000 for item in items)
                for items in hidden.values()
            ):
                raise InvalidVault()
            colors = settings.get("category_colors", {})
            if not isinstance(colors, dict) or any(str(uuid.UUID(cid)) != cid or not isinstance(color, str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", color) for cid, color in colors.items()):
                raise InvalidVault()
            if settings.get("theme") not in ("system", "light", "dark") or type(settings.get("lock_minutes")) is not int or not 1 <= settings["lock_minutes"] <= 1440:
                raise InvalidVault()
            if "sync_minutes" in settings and (type(settings["sync_minutes"]) is not int or not 0 <= settings["sync_minutes"] <= 1440):
                raise InvalidVault()
            if "generator" in settings:
                g = settings["generator"]
                if not isinstance(g, dict) or set(g) != {"length", "count", "lower", "upper", "digits", "symbols", "exclude_similar"}:
                    raise InvalidVault()
                if type(g["length"]) is not int or not 8 <= g["length"] <= 128 or type(g["count"]) is not int or not 1 <= g["count"] <= 100:
                    raise InvalidVault()
                if any(type(g[k]) is not bool for k in ("lower", "upper", "digits", "symbols", "exclude_similar")) or not any(g[k] for k in ("lower", "upper", "digits", "symbols")):
                    raise InvalidVault()
            for key, draft in document["drafts"].items():
                if key != "new":
                    if str(uuid.UUID(key)) != key:
                        raise InvalidVault()
                if not valid_fields(draft, {"category"}):
                    raise InvalidVault()
                if draft["category"] is not None and not isinstance(draft["category"], str):
                    raise InvalidVault()
            if document["sync"] is not None:
                validate_metadata = sync_module().validate_metadata
                validate_metadata(document["sync"])
            return document
        except (KeyError, TypeError, ValueError, AttributeError):
            raise InvalidVault() from None


    def save_entry(doc, values, entry_id=None):
        values = dict(values)
        if values.get("entry_type") == "password":
            if not isinstance(values.get("password"), str) or not values["password"]:
                raise VaultError("Укажите пароль.")
            if not isinstance(values.get("note", ""), str):
                raise VaultError("Недопустимая заметка.")
            values["title"] = password_title(values.get("note", ""))
        if not isinstance(values.get("title"), str) or not values["title"].strip():
            raise VaultError("Укажите название записи.")
        if set(values) - (set(FIELDS) | {"category", "entry_type", "additional_fields", "color", "allow_spaces"}):
            raise VaultError("Неизвестные поля записи.")
        if any(not isinstance(values.get(f, ""), str) or len(values.get(f, "")) > 100_000 for f in FIELDS):
            raise VaultError("Недопустимые поля записи.")
        category = values.get("category")
        if category is not None and category not in doc["categories"]:
            raise VaultError("Категория не найдена.")
        if entry_id is not None and entry_id not in doc["entries"]:
            raise VaultError("Запись не найдена.")
        entry_id = entry_id or str(uuid.uuid4())
        record = {f: values.get(f, "") for f in FIELDS}
        color = values.get("color", doc["entries"].get(entry_id, {}).get("color"))
        if color is not None:
            record["color"] = color
        if "additional_fields" in values:
            record["additional_fields"] = deepcopy(values["additional_fields"])
        record.update(id=entry_id, category=category, deleted_at=None, updated_at=now())
        if "entry_type" in values:
            record["entry_type"] = values["entry_type"]
        if values.get("allow_spaces") is True:
            record["allow_spaces"] = True
        if not valid_fields(record, {"id", "category", "deleted_at", "updated_at"}):
            raise VaultError("Недопустимые поля записи.")
        doc["entries"][entry_id] = record
        doc["drafts"].pop(entry_id, None)
        return entry_id


    def category(doc, name, category_id=None, *, parent_id=None):
        if not isinstance(name, str) or not name.strip() or len(name) > 256:
            raise VaultError("Название категории должно содержать от 1 до 256 символов.")
        if name in doc["categories"].values() and doc["categories"].get(category_id) != name:
            raise VaultError("Такая категория уже существует.")
        cid = category_id or str(uuid.uuid4())
        if parent_id is not None and (parent_id not in doc["categories"] or parent_id in category_descendants(doc, cid)):
            raise VaultError("Категорию нельзя поместить внутрь неё самой или её подкатегории.")
        doc["categories"][cid] = name
        if parent_id is not None:
            doc.setdefault("category_parents", {})[cid] = parent_id
        return cid


    def category_descendants(doc, cid):
        result, pending, children = {cid}, [cid], {}
        for child, parent in doc.get("category_parents", {}).items():
            children.setdefault(parent, []).append(child)
        while pending:
            for child in children.get(pending.pop(), []):
                if child not in result:
                    result.add(child)
                    pending.append(child)
        return result


    def move_category(doc, cid, parent_id=None):
        if cid not in doc["categories"] or (parent_id is not None and parent_id not in doc["categories"]):
            raise VaultError("Категория не найдена.")
        if parent_id in category_descendants(doc, cid):
            raise VaultError("Категорию нельзя поместить внутрь неё самой или её подкатегории.")
        parents = doc.setdefault("category_parents", {})
        if parent_id is None:
            parents.pop(cid, None)
        else:
            parents[cid] = parent_id


    def category_rows(doc):
        children = {}
        for cid in doc["categories"]:
            children.setdefault(doc.get("category_parents", {}).get(cid), []).append(cid)
        result, pending = [], [(cid, 0) for cid in reversed(children.get(None, []))]
        while pending:
            cid, depth = pending.pop()
            result.append((cid, doc["categories"][cid], depth))
            pending.extend((child, depth + 1) for child in reversed(children.get(cid, [])))
        return result


    def category_path(doc, cid):
        names, seen = [], set()
        while cid in doc["categories"] and cid not in seen:
            seen.add(cid)
            names.append(doc["categories"][cid])
            cid = doc.get("category_parents", {}).get(cid)
        return " / ".join(reversed(names))


    def normalize_category_parents(doc):
        parents = {cid: parent for cid, parent in doc.get("category_parents", {}).items()
                   if cid in doc["categories"] and parent in doc["categories"] and cid != parent}
        cyclic = set()
        for cid in sorted(parents):
            chain, positions = [], {}
            while cid in parents:
                if cid in positions:
                    cyclic.update(chain[positions[cid]:])
                    break
                positions[cid] = len(chain)
                chain.append(cid)
                cid = parents[cid]
        doc["category_parents"] = {cid: parent for cid, parent in parents.items() if cid not in cyclic}
        return doc


    def delete_category(doc, cid):
        parents = doc.setdefault("category_parents", {})
        parent = parents.pop(cid, None)
        for child in list(parents):
            if parents[child] == cid:
                if parent is None:
                    del parents[child]
                else:
                    parents[child] = parent
        doc["categories"].pop(cid)
        doc["settings"].get("category_colors", {}).pop(cid, None)
        for draft in doc["drafts"].values():
            if draft["category"] == cid:
                draft["category"] = None
        for entry in doc["entries"].values():
            if entry["category"] == cid:
                entry.update(category=None, updated_at=now())


    def trash(doc, entry_id):
        doc["entries"][entry_id].update(deleted_at=now(), updated_at=now())
        doc["drafts"].pop(entry_id, None)


    def restore(doc, entry_id):
        doc["entries"][entry_id].update(deleted_at=None, updated_at=now())


    def purge(doc, entry_id):
        doc["entries"].pop(entry_id)
        doc["drafts"].pop(entry_id, None)
        doc["tombstones"][entry_id] = now()


    def empty_trash(doc):
        ids = [eid for eid, entry in doc["entries"].items() if entry["deleted_at"]]
        for eid in ids:
            purge(doc, eid)
        return len(ids)


    def expire_trash(doc, at=None):
        cutoff = (at or datetime.now(timezone.utc)) - timedelta(days=30)
        for eid, entry in list(doc["entries"].items()):
            if entry["deleted_at"] and datetime.fromisoformat(entry["deleted_at"]) <= cutoff:
                purge(doc, eid)


    def search(doc, query="", category_id="all", deleted=False):
        query = query.strip().casefold()
        phone_query = re.sub(r"[^0-9]", "", query) if re.fullmatch(r"\+?[0-9\s().-]+", query) else ""
        def matches(entry):
            values = [entry.get(f, "") for f in FIELDS] + [v for items in additional_fields(entry).values() for v in items]
            return (any(query in value.casefold() for value in values)
                    or bool(phone_query and any(phone_query in re.sub(r"[^0-9]", "", number)
                        for value in values for number in re.findall(r"\+?[0-9][0-9\s().-]*", value))))

        selected = category_descendants(doc, category_id)
        return [deepcopy(e) for e in doc["entries"].values()
                if bool(e["deleted_at"]) == deleted and (category_id == "all" or ((category_id is not None or e.get("entry_type") != "password") and e["category"] in selected)
                    or (category_id == "other-passwords" and e.get("entry_type") == "password"))
                and matches(e)]


    def backup_diff(current, previous):
        a, b = current["entries"], previous["entries"]
        return {"added": len(b.keys() - a.keys()), "removed": len(a.keys() - b.keys()),
                "changed": sum(a[k] != b[k] for k in a.keys() & b.keys()),
                "categories_changed": current["categories"] != previous["categories"]}


    def entry_changes(before, after):
        changes = []
        old, new = before["entries"], after["entries"]
        for key in old.keys() | new.keys() | after["tombstones"].keys():
            a, b = old.get(key), new.get(key)
            fields = []
            if b is None:
                if a or key not in before["tombstones"]:
                    fields.append("Удалена окончательно" if key in after["tombstones"] else "Отсутствует в версии")
            elif a is None:
                fields.append("Добавлена в корзину" if b["deleted_at"] else "Добавлена")
            else:
                if bool(a["deleted_at"]) != bool(b["deleted_at"]):
                    fields.append("В корзине" if b["deleted_at"] else "Восстановлена из корзины")
                extra_a, extra_b = additional_fields(a), additional_fields(b)
                for name, label in FIELD_NAMES.items():
                    if a.get(name, "") != b.get(name, "") or extra_a.get(name, []) != extra_b.get(name, []):
                        fields.append("Изменено поле «" + label + "»")
                if a["category"] == b["category"] and a["category"] and category_path(before, a["category"]) != category_path(after, b["category"]):
                    fields.append("Изменён путь категории")
            if fields:
                changes.append((key, (b or a or {}).get("title", key), fields))
        return sorted(changes, key=lambda row: (row[1].casefold(), row[0]))


    def describe_changes(before, after):
        return "\n".join(f"{title} — {', '.join(fields)}" for _, title, fields in entry_changes(before, after)) or "Изменившихся записей нет."

    return SimpleNamespace(
        CREDENTIAL_FIELDS=CREDENTIAL_FIELDS,
        EXTRA_FIELDS=EXTRA_FIELDS,
        FIELDS=FIELDS,
        FIELD_NAMES=FIELD_NAMES,
        OPTIONAL_FIELDS=OPTIONAL_FIELDS,
        SECRET_FIELDS=SECRET_FIELDS,
        SPACE_MESSAGE=SPACE_MESSAGE,
        SUGGESTION_FIELDS=SUGGESTION_FIELDS,
        additional_fields=additional_fields,
        backup_diff=backup_diff,
        bulk_edit=bulk_edit,
        category=category,
        category_descendants=category_descendants,
        category_path=category_path,
        category_rows=category_rows,
        delete_category=delete_category,
        describe_changes=describe_changes,
        display_fields=display_fields,
        empty_trash=empty_trash,
        entry_changes=entry_changes,
        expire_trash=expire_trash,
        hide_suggestion=hide_suggestion,
        migrate_old_passwords=migrate_old_passwords,
        move_category=move_category,
        new_document=new_document,
        normalize_category_parents=normalize_category_parents,
        now=now,
        password_title=password_title,
        paste_passwords=paste_passwords,
        purge=purge,
        repair_spaces=repair_spaces,
        restore=restore,
        save_entry=save_entry,
        search=search,
        space_fields=space_fields,
        space_problems=space_problems,
        suggestion_sources=suggestion_sources,
        suggestions=suggestions,
        trash=trash,
        valid_additional=valid_additional,
        valid_fields=valid_fields,
        validate=validate,
    )


@cache
def paths_module():
    """Installed builds keep data in AppData; portable builds use their own directory."""
    import os
    from pathlib import Path
    import sys


    def data_root():
        executable = Path(sys.executable).resolve().parent
        if getattr(sys, "frozen", False) and (executable / "portable.flag").is_file():
            return executable / "data"
        return Path(os.environ.get("LOCALAPPDATA", str(Path.home() / ".local" / "share"))) / "PersonalPasswordManagerV2"


    def migrate_legacy(root):
        """Copy an inactive v1 profile once, verifying every byte before publication."""
        import hashlib
        import json
        import shutil
        import uuid

        root = Path(root).resolve()
        if root.name != "PersonalPasswordManagerV2":
            return False
        if root.exists() and any(root.iterdir()):
            return False
        legacy = root.parent / "PersonalPasswordManager"
        if not (legacy / "CURRENT").is_file():
            return False
        VaultError = errors_module().VaultError
        if legacy.is_symlink() or legacy.is_junction():
            raise VaultError("Каталог старого хранилища не должен быть ссылкой.")
        # This lock refuses to copy a profile while v1 is modifying it.
        source = storage_module().Store(legacy)
        staging = root.parent / (".pm-v2-migration-" + uuid.uuid4().hex)
        try:
            source.generation()
            staging.mkdir()
            hashes = {}
            for path in legacy.iterdir():
                try:
                    generation = str(uuid.UUID(path.name)) == path.name
                except ValueError:
                    generation = False
                if path.name not in {"CURRENT", "preferences.json", "google-connection.dpapi",
                                     "switched-vaults", "sync-blocked"} and not generation and not path.name.startswith("damaged-"):
                    continue
                candidates = [path]
                if path.is_dir() and not path.is_symlink() and not path.is_junction():
                    pending = [path]
                    while pending:
                        folder = pending.pop()
                        for item in folder.iterdir():
                            if item.is_symlink() or item.is_junction():
                                raise VaultError("Перенос хранилища остановлен: обнаружена ссылка.")
                            candidates.append(item)
                            if item.is_dir():
                                pending.append(item)
                for item in candidates:
                    if item.is_symlink() or item.is_junction() or not item.resolve().is_relative_to(legacy.resolve()):
                        raise VaultError("Перенос хранилища остановлен: обнаружена ссылка.")
                    destination = staging / item.relative_to(legacy)
                    if item.is_dir():
                        destination.mkdir(parents=True, exist_ok=True)
                    else:
                        with item.open("rb") as incoming, destination.open("xb") as outgoing:
                            shutil.copyfileobj(incoming, outgoing)
                            outgoing.flush()
                            os.fsync(outgoing.fileno())
                        with item.open("rb") as check:
                            before = hashlib.file_digest(check, "sha256").hexdigest()
                        with destination.open("rb") as check:
                            after = hashlib.file_digest(check, "sha256").hexdigest()
                        if before != after:
                            raise VaultError("Проверка копии хранилища не пройдена.")
                        hashes[item.relative_to(legacy).as_posix()] = after
            probe = storage_module().Store(staging)
            try:
                probe.generation()
                for snapshot in probe.snapshots():
                    crypto_module().checked_envelope(snapshot.read_bytes())
            finally:
                probe.close()
            (staging / "migration.json").write_text(json.dumps({"from": "v1", "files": hashes}, indent=2), encoding="utf-8")
            if root.exists():
                root.rmdir()  # succeeds only when still empty
            os.rename(staging, root)
            return True
        finally:
            source.close()
            if staging.exists():
                target = staging.resolve()
                if target.parent != root.parent or not target.name.startswith(".pm-v2-migration-"):
                    raise VaultError("Некорректный временный каталог переноса.")
                shutil.rmtree(target)

    return SimpleNamespace(
        data_root=data_root,
        migrate_legacy=migrate_legacy,
    )


@cache
def preferences_module():
    """Non-secret application preferences available before vault unlock."""
    import json
    import os
    from pathlib import Path
    import uuid

    VaultError = errors_module().VaultError

    CLOSE_ACTIONS = {"ask", "tray", "quit"}
    WINDOW_MODES = {"normal", "maximized", "fullscreen"}


    class Preferences:
        def __init__(self, root):
            self.path = Path(root) / "preferences.json"
            self.close_action = "ask"
            self.window_mode = "normal"
            self.last_opened_vault = None
            self.entry_sort = "title"
            try:
                with self.path.open("rb") as stream:
                    data = stream.read(1025)
                value = json.loads(data)
                if len(data) <= 1024 and isinstance(value, dict):
                    action, mode = value.get("close_action"), value.get("window_mode")
                    if isinstance(action, str) and action in CLOSE_ACTIONS:
                        self.close_action = action
                    if isinstance(mode, str) and mode in WINDOW_MODES:
                        self.window_mode = mode
                    if value.get("entry_sort") in ("title", "updated", "category"):
                        self.entry_sort = value["entry_sort"]
                    last = value.get("last_opened_vault")
                    if isinstance(last, str) and str(uuid.UUID(last)) == last:
                        self.last_opened_vault = last
            except (OSError, ValueError, TypeError, AttributeError):
                pass

        def save_close_action(self, action):
            if not isinstance(action, str) or action not in CLOSE_ACTIONS:
                raise VaultError("Неизвестное действие при закрытии приложения.")
            self._save(action, self.window_mode)

        def save_window_mode(self, mode):
            if not isinstance(mode, str) or mode not in WINDOW_MODES:
                raise VaultError("Неизвестное состояние окна.")
            self._save(self.close_action, mode)

        def save_last_opened_vault(self, value):
            try:
                if not isinstance(value, str) or str(uuid.UUID(value)) != value:
                    raise ValueError()
            except (ValueError, TypeError, AttributeError):
                raise VaultError("Некорректный идентификатор хранилища.") from None
            if self.last_opened_vault != value:
                self._save(self.close_action, self.window_mode, value)

        def save_entry_sort(self, order):
            if order not in ("title", "updated", "category"):
                raise VaultError("Неизвестный порядок сортировки записей.")
            self._save(self.close_action, self.window_mode, order=order)

        def _save(self, action, mode, last=None, order=None):
            last = last or self.last_opened_vault
            order = order or self.entry_sort
            temporary = self.path.with_name("preferences-" + uuid.uuid4().hex + ".tmp")
            try:
                with temporary.open("x", encoding="utf-8") as stream:
                    value = {"close_action": action, "window_mode": mode}
                    if order != "title":
                        value["entry_sort"] = order
                    if last:
                        value["last_opened_vault"] = last
                    json.dump(value, stream)
                    stream.flush()
                    os.fsync(stream.fileno())
                os.replace(temporary, self.path)
            finally:
                temporary.unlink(missing_ok=True)
            self.close_action = action
            self.window_mode = mode
            self.last_opened_vault = last
            self.entry_sort = order

    return SimpleNamespace(
        Preferences=Preferences,
    )


@cache
def protected_module():
    """User-bound Windows DPAPI, fail closed on other platforms."""
    import ctypes
    from ctypes import wintypes
    import os
    from pathlib import Path
    import uuid

    canonical = crypto_module().canonical
    parse = crypto_module().parse
    VaultError = errors_module().VaultError
    read_bounded = storage_module().read_bounded
    write_fsynced = storage_module().write_fsynced


    class Blob(ctypes.Structure):
        _fields_ = [("length", wintypes.DWORD), ("data", ctypes.POINTER(ctypes.c_ubyte))]


    def _dpapi(data, decrypt=False):
        if os.name != "nt":
            raise VaultError("Защищённое подключение Google доступно только в Windows.")
        if not data or len(data) > 256 * 1024:
            raise VaultError("Некорректные данные подключения.")
        buffer = ctypes.create_string_buffer(data)
        source = Blob(len(data), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_ubyte)))
        output = Blob()
        crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.LocalFree.argtypes, kernel32.LocalFree.restype = [ctypes.c_void_p], ctypes.c_void_p
        if decrypt:
            function = crypt32.CryptUnprotectData
            function.argtypes = [ctypes.POINTER(Blob), ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(Blob)]
        else:
            function = crypt32.CryptProtectData
            function.argtypes = [ctypes.POINTER(Blob), wintypes.LPCWSTR, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(Blob)]
        function.restype = wintypes.BOOL
        if not function(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(output)):
            raise VaultError("Windows не смогла защитить или открыть данные подключения.")
        try:
            return ctypes.string_at(output.data, output.length)
        finally:
            ctypes.memset(output.data, 0, output.length)
            kernel32.LocalFree(output.data)


    class ProtectedConnection:
        def __init__(self, root):
            self.path = Path(root) / "google-connection.dpapi"

        @property
        def exists(self): return self.path.exists()

        def load(self):
            return parse(_dpapi(read_bounded(self.path, 256 * 1024), decrypt=True))

        def save(self, value):
            ciphertext = _dpapi(canonical(value))
            temporary = self.path.with_name(f"connection-{uuid.uuid4()}.tmp")
            try:
                write_fsynced(temporary, ciphertext)
                os.replace(temporary, self.path)
            finally:
                temporary.unlink(missing_ok=True)

        def disconnect(self):
            self.path.unlink(missing_ok=True)

    return SimpleNamespace(
        ProtectedConnection=ProtectedConnection,
    )


@cache
def session_module():
    from copy import deepcopy
    import uuid

    model = model_module()
    VaultError = errors_module().VaultError


    class Session:
        def __init__(self, store):
            self.store = store
            self.access = None
            self.document = None
            self.actor = str(uuid.uuid4())

        @property
        def unlocked(self):
            return self.access is not None

        def open(self, password):
            access, doc = self.store.open(password)
            # Expiry is an explicit new persisted state, never a read-time disappearance.
            expired = deepcopy(doc)
            model.expire_trash(expired)
            model.migrate_old_passwords(expired)
            if expired != doc:
                track = sync_state_module().track
                track(doc, expired, self.actor)
                expired["revision"] += 1
                self.store.commit(access, expired)
                doc = expired
            self.access, self.document = access, doc

        def mutate(self, operation):
            if not self.unlocked:
                raise VaultError("Хранилище заблокировано.")
            updated = deepcopy(self.document)
            result = operation(updated)
            track = sync_state_module().track
            track(self.document, updated, self.actor)
            updated["revision"] += 1
            self.store.commit(self.access, updated)
            self.document = updated
            return result

        def lock(self):
            self.access = None
            self.document = None

    return SimpleNamespace(
        Session=Session,
    )


@cache
def storage_module():
    """Copy-on-write generations; CURRENT is the single atomic commit point.

The caller holds Store's interprocess lock for the entire unlocked session.
All files in a generation are encrypted before its manifest can be published.
"""
    from pathlib import Path
    from copy import deepcopy
    import os
    import shutil
    import uuid

    Access = crypto_module().Access
    MAX_FILE = crypto_module().MAX_FILE
    canonical = crypto_module().canonical
    parse = crypto_module().parse
    unlock = crypto_module().unlock
    InvalidVault = errors_module().InvalidVault
    StorageError = errors_module().StorageError
    VaultError = errors_module().VaultError
    model = model_module()


    def read_bounded(path, limit=MAX_FILE):
        with Path(path).open("rb") as stream:
            data = stream.read(limit + 1)
        if len(data) > limit:
            raise InvalidVault()
        return data


    def write_fsynced(path, data):
        with Path(path).open("xb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())


    def export_blob(destination, blob):
        destination = Path(destination)
        if destination.exists():
            raise VaultError("Для экспорта выберите новое имя файла.")
        temporary = destination.with_name(f".{uuid.uuid4()}.tmp")
        try:
            write_fsynced(temporary, blob)
            if os.name == "nt":
                os.rename(temporary, destination)
            else:
                os.link(temporary, destination)
        except OSError:
            raise StorageError() from None
        finally:
            temporary.unlink(missing_ok=True)


    class Store:
        def __init__(self, root):
            self.root = Path(root)
            self.root.mkdir(parents=True, exist_ok=True)
            self._lock = None
            self.cleanup_pending = False
            self.acquire()

        def acquire(self):
            self._lock = (self.root / "session.lock").open("a+b")
            try:
                self._lock.seek(0)
                if self._lock.read(1) == b"":
                    self._lock.write(b"0")
                    self._lock.flush()
                self._lock.seek(0)
                if os.name == "nt":
                    import msvcrt
                    msvcrt.locking(self._lock.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(self._lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                self._lock.close()
                self._lock = None
                raise VaultError("Хранилище уже открыто другим экземпляром приложения.") from None

        def close(self):
            if self._lock:
                self._lock.close()
                self._lock = None

        @property
        def exists(self):
            return (self.root / "CURRENT").exists()

        def generation(self):
            manifest = parse(read_bounded(self.root / "CURRENT", 256))
            if not isinstance(manifest, dict) or set(manifest) != {"generation", "count"}:
                raise InvalidVault()
            name = manifest["generation"]
            try:
                if str(uuid.UUID(name)) != name or type(manifest["count"]) is not int or not 1 <= manifest["count"] <= 8:
                    raise InvalidVault()
            except (ValueError, TypeError, AttributeError):
                raise InvalidVault() from None
            return self.root / name, manifest["count"]

        def snapshots(self):
            folder, count = self.generation()
            return [folder / f"{i}.pmvault" for i in range(count)]

        def open(self, secret, *, recovery=False, index=0):
            paths = self.snapshots()
            access, document = unlock(read_bounded(paths[index]), secret, recovery=recovery)
            return access, model.validate(document)

        def delete_local_save(self):
            """Delete local encrypted vault data while holding the interprocess lock."""
            import re
            targets = [p for p in self.root.iterdir() if p.name == "CURRENT" or re.fullmatch(r"[0-9a-f-]{36}", p.name) or p.name.startswith(("damaged-", "sync-blocked", "switched-vaults"))]
            for path in targets:
                if path.is_symlink() or path.is_junction() or not path.resolve().is_relative_to(self.root.resolve()):
                    raise StorageError()
            # Remove the active pointer first so partial failure cannot reopen a removed generation.
            targets.sort(key=lambda p: p.name != "CURRENT")
            for path in targets:
                if path.is_dir(): shutil.rmtree(path)
                else: path.unlink()

        def create(self, password):
            if self.exists:
                raise VaultError("Хранилище уже существует.")
            access, recovery = Access.create(password)
            document = model.new_document()
            self.commit(access, document)
            return access, document, recovery

        def commit(self, access, document, *, previous_access=None, replace_current=False):
            """Preserve up to 7 previous successful states, re-encrypting on key changes."""
            model.validate(document)
            blobs = [access.encode(document)]
            if self.exists:
                previous = self.snapshots()[1:] if previous_access or replace_current else self.snapshots()[:7]
                for path in previous:
                    blob = read_bounded(path)
                    if previous_access:
                        blob = access.encode(model.validate(previous_access.decode(blob)))
                    blobs.append(blob)
            self._publish(blobs)

        def switch_to_copy(self, access, document):
            """Archive every current ciphertext before selecting an independent vault."""
            model.validate(document)
            encoded = access.encode(document)
            archive = None
            if self.exists:
                archive = self.root / "switched-vaults" / str(uuid.uuid4())
                try:
                    archive.mkdir(parents=True)
                    for index, source in enumerate(self.snapshots()):
                        blob = read_bounded(source)
                        target = archive / f"{index}.pmvault"
                        write_fsynced(target, blob)
                        if read_bounded(target) != blob:
                            raise StorageError()
                except OSError:
                    raise StorageError() from None
            self._publish([encoded])
            return archive

        def _publish(self, blobs):
            folder = self.root / str(uuid.uuid4())
            pointer = self.root / f"pointer-{uuid.uuid4()}.tmp"
            try:
                folder.mkdir()
                for i, blob in enumerate(blobs):
                    write_fsynced(folder / f"{i}.pmvault", blob)
                write_fsynced(pointer, canonical({"generation": folder.name, "count": len(blobs)}))
                os.replace(pointer, self.root / "CURRENT")
            except OSError:
                # Do not touch CURRENT or previous generations on any pre-commit failure.
                shutil.rmtree(folder, ignore_errors=True)
                pointer.unlink(missing_ok=True)
                raise StorageError() from None
            try:
                self.cleanup_pending = bool(self.cleanup())
            except OSError:
                # Commit has already succeeded: caller must update its in-memory state.
                self.cleanup_pending = True

        def cleanup(self):
            """Delete only UUID directories owned by this repository; never follow links."""
            current, _ = self.generation()
            pending = []
            for path in self.root.iterdir():
                try:
                    owned = str(uuid.UUID(path.name)) == path.name
                except ValueError:
                    owned = False
                if owned and path != current and path.is_dir() and not path.is_symlink() and not path.is_junction():
                    try:
                        shutil.rmtree(path)
                    except OSError:
                        pending.append(path.name)
            return pending

        def export(self, destination):
            blob = read_bounded(self.snapshots()[0])
            export_blob(destination, blob)

        def restore_backup(self, access, current, index):
            if not 1 <= index < len(self.snapshots()):
                raise VaultError("Резервное состояние не найдено.")
            previous = model.validate(access.decode(read_bounded(self.snapshots()[index])))
            # Keep tombstones and explicitly tombstone entries removed by restore.
            previous["tombstones"].update(current["tombstones"])
            for eid in current["entries"].keys() - previous["entries"].keys():
                previous["tombstones"][eid] = model.now()
            for eid in previous["entries"]:
                previous["tombstones"].pop(eid, None)
            previous["revision"] = current["revision"] + 1
            previous["drafts"] = current["drafts"]
            previous["sync"] = deepcopy(current["sync"])
            track = sync_state_module().track
            track(current, previous, str(uuid.uuid4()))
            self.commit(access, previous)
            return previous

        def recover_damaged(self, secret, index):
            """Explicit recovery only: preserve every source byte in a quarantine directory."""
            access, doc = self.open(secret, index=index)
            paths = self.snapshots()
            quarantine = self.root / f"damaged-{uuid.uuid4()}"
            quarantine.mkdir()
            valid = []
            try:
                for path in paths:
                    blob = read_bounded(path)
                    write_fsynced(quarantine / path.name, blob)
                    try:
                        previous = model.validate(access.decode(blob))
                        valid.append((previous, blob))
                    except InvalidVault:
                        pass
                doc["revision"] = max([state["revision"] for state, _ in valid] + [doc["revision"]]) + 1
                self._publish([access.encode(doc), *[blob for _, blob in valid[:7]]])
            except OSError:
                raise StorageError() from None
            return access, doc

        def change_password(self, access, doc, current_password, new_password):
            checked, _ = self.open(current_password)
            if checked.key != access.key:
                raise InvalidVault()
            updated = access.change_password(new_password)
            self.commit(updated, doc, previous_access=access)
            return updated

        def rotate_recovery(self, access, doc, current_password, new_recovery):
            checked, _ = self.open(current_password)
            if checked.key != access.key:
                raise InvalidVault()
            updated, _ = Access.create(current_password, new_recovery, access.header["vault_id"], access.header["epoch"] + 1)
            self.commit(updated, doc, previous_access=access)
            return updated

        def recover(self, recovery_key, new_password):
            access, doc = self.open(recovery_key, recovery=True)
            updated = access.change_password(new_password)
            self.commit(updated, doc, previous_access=access)
            return updated, doc

    return SimpleNamespace(
        Store=Store,
        export_blob=export_blob,
        read_bounded=read_bounded,
        write_fsynced=write_fsynced,
    )


@cache
def sync_module():
    """Durable, retryable encrypted version exchange. Transport never receives a DEK."""
    from copy import deepcopy
    import hashlib
    import re
    import uuid

    b64 = crypto_module().b64
    unb64 = crypto_module().unb64
    canonical = crypto_module().canonical
    checked_envelope = crypto_module().checked_envelope
    InvalidVault = errors_module().InvalidVault
    VaultError = errors_module().VaultError
    sync_state = sync_state_module()

    MAX_CLOUD = 4 * 1024 * 1024
    MAX_VERSIONS = 1000


    class SyncError(VaultError):
        pass


    class AccessConflict(SyncError):
        def __init__(self):
            super().__init__("Обнаружена версия с другим доступом или другое хранилище. Локальные изменения сохранены, публикация остановлена. Для переноса разблокируйте обе версии и подтвердите объединение.")


    def digest(value):
        return hashlib.sha256(value).hexdigest()


    def header_id(access):
        return digest(canonical(access.header))


    def state_id(access, state):
        return digest(canonical([access.header, state]))


    def validate_metadata(metadata):
        if not isinstance(metadata, dict) or set(metadata) != {"state", "pending", "published", "seen"}:
            raise InvalidVault()
        sync_state.validate(metadata["state"])
        if not isinstance(metadata["seen"], dict) or len(metadata["seen"]) > 10_000:
            raise InvalidVault()
        for version, observed in metadata["seen"].items():
            sync_state.identifier(version)
            if not isinstance(observed, dict) or set(observed) != {"digest", "vector"}:
                raise InvalidVault()
            fingerprint = observed["digest"]
            if not isinstance(fingerprint, str) or not re.fullmatch("[0-9a-f]{64}", fingerprint):
                raise InvalidVault()
            sync_state.validate({"vector": observed["vector"], "registers": {}})
        if metadata["published"] is not None and (not isinstance(metadata["published"], str) or not re.fullmatch("[0-9a-f]{64}", metadata["published"])):
            raise InvalidVault()
        pending = metadata["pending"]
        if pending is not None:
            if not isinstance(pending, dict) or set(pending) != {"id", "blob", "state_id"}:
                raise InvalidVault()
            sync_state.identifier(pending["id"])
            if len(unb64(pending["blob"])) > MAX_CLOUD:
                raise InvalidVault()
            if not isinstance(pending["state_id"], str) or not re.fullmatch("[0-9a-f]{64}", pending["state_id"]):
                raise InvalidVault()


    def version_payload(blob, access, version_id):
        if len(blob) > MAX_CLOUD:
            raise InvalidVault()
        payload = access.decode(blob)
        if set(payload) != {"protocol", "id", "state"} or type(payload["protocol"]) is not int or payload["protocol"] != 1 or payload["id"] != version_id:
            raise InvalidVault()
        sync_state.identifier(version_id)
        sync_state.validate(payload["state"])
        return payload


    class SyncEngine:
        def __init__(self, session):
            self.session = session

        def _require(self):
            if not self.session.unlocked:
                raise SyncError("Синхронизация приостановлена: хранилище заблокировано.")

        def _save(self, document):
            self._require()
            if document == self.session.document:
                return
            shared_changed = sync_state.shared(document) != sync_state.shared(self.session.document)
            document["revision"] = self.session.document["revision"] + 1
            self.session.store.commit(self.session.access, document, replace_current=not shared_changed)
            self.session.document = document

        def initialize(self):
            self._require()
            doc = deepcopy(self.session.document)
            if self.session.document["sync"] is None:
                doc["sync"] = {"state": sync_state.seed(doc, self.session.actor), "pending": None,
                               "published": None, "seen": {}}
            else:
                sync_state.migrate_category_colors(doc, self.session.actor)
            self._save(doc)

        def prepare(self, remote):
            """Consume a complete bounded listing. Persist merge + immutable queue before I/O."""
            self.initialize()
            if not isinstance(remote, dict) or len(remote) > MAX_VERSIONS:
                raise SyncError("Слишком много облачных версий; требуется проверка истории.")
            if any(not isinstance(blob, bytes) or len(blob) > MAX_CLOUD for blob in remote.values()) or sum(len(blob) for blob in remote.values()) > 64 * 1024 * 1024:
                raise SyncError("Облачная история превышает безопасный предел загрузки.")
            doc = deepcopy(self.session.document)
            metadata = doc["sync"]
            access = self.session.access
            if metadata["pending"] is not None and checked_envelope(unb64(metadata["pending"]["blob"]))["header"] != access.header:
                old_pending = metadata["pending"]
                old_blob = unb64(old_pending["blob"])
                self._preserve(old_blob)
                # It was authored and saved locally before rekey; current state causally covers it.
                metadata["seen"][old_pending["id"]] = {"digest": digest(old_blob), "vector": deepcopy(metadata["state"]["vector"])}
                metadata["pending"] = None
            state = metadata["state"]
            parsed = {}
            blocked = False
            for version, blob in remote.items():
                sync_state.identifier(version)
                envelope = checked_envelope(blob)
                if envelope["header"] != access.header:
                    if metadata["seen"].get(version, {}).get("digest") != digest(blob):
                        self._preserve(blob)
                        blocked = True
                    continue
                payload = version_payload(blob, access, version)
                state = sync_state.merge(state, payload["state"])
                parsed[version] = payload
                metadata["seen"][version] = {"digest": digest(blob), "vector": deepcopy(payload["state"]["vector"])}
            if blocked:
                # An encrypted copy of local unsent state remains separate for manual migration.
                self._preserve(access.encode(self.session.document))
                raise AccessConflict()
            metadata["state"] = state
            doc = sync_state.project(doc, state)
            pending = metadata["pending"]
            # First retry the exact existing version. Later edits are published on the next pass.
            represented = any(payload["state"] == state for payload in parsed.values())
            if pending is None and (metadata["published"] != state_id(access, state) or not represented):
                version = str(uuid.uuid4())
                blob = access.encode({"protocol": 1, "id": version, "state": state})
                if len(blob) > MAX_CLOUD:
                    raise SyncError("Облачная версия превышает 4 МиБ; локальные данные сохранены.")
                metadata["pending"] = {"id": version, "blob": b64(blob), "state_id": state_id(access, state)}
            # project made a copy; attach the final metadata, including pending/seen.
            doc["sync"] = metadata
            self._save(doc)
            return deepcopy(metadata["pending"])

        def preview_changes(self, remote):
            """Project incoming versions in memory without altering the saved vault."""
            self._require()
            doc = deepcopy(self.session.document)
            access = self.session.access
            if doc["sync"] is None:
                doc["sync"] = {"state": sync_state.seed(doc, self.session.actor),
                               "pending": None, "published": None, "seen": {}}
            state = doc["sync"]["state"]
            for version, blob in remote.items():
                if doc["sync"]["seen"].get(version, {}).get("digest") == digest(blob):
                    continue
                state = sync_state.merge(state, version_payload(blob, access, version)["state"])
            incoming = sync_state.project(doc, state)
            describe_changes = model_module().describe_changes
            return describe_changes(doc, incoming)

        def _preserve(self, blob):
            write_fsynced = storage_module().write_fsynced
            folder = self.session.store.root / "sync-blocked"
            folder.mkdir(exist_ok=True)
            path = folder / (digest(blob) + ".pmvault")
            if not path.exists():
                write_fsynced(path, blob)

        def acknowledge(self, version, blob):
            self._require()
            doc = deepcopy(self.session.document)
            meta = doc["sync"]
            pending = meta["pending"]
            if pending is None or pending["id"] != version or unb64(pending["blob"]) != blob:
                raise SyncError("Публикация не подтверждена: облачная версия не совпадает с очередью.")
            payload = version_payload(blob, self.session.access, version)
            meta["seen"][version] = {"digest": digest(blob), "vector": deepcopy(payload["state"]["vector"])}
            meta["published"] = pending["state_id"]
            meta["pending"] = None
            self._save(doc)

        def resolve(self, key, dot):
            self.initialize()
            doc = deepcopy(self.session.document)
            state = doc["sync"]["state"]
            variants = sync_state.conflicts(state).get(key, {})
            if dot not in variants:
                raise SyncError("Выбранный вариант конфликта уже изменился.")
            sync_state.write(state, self.session.actor, key, variants[dot])
            self._save(sync_state.project(doc, state))

        def import_unlocked(self, blob, foreign_access, payload, *, adopt_access=False):
            """Called only after explicit GUI confirmation and independent source unlock."""
            model = model_module()
            self.initialize()
            self._preserve(blob)
            self._preserve(self.session.access.encode(self.session.document))
            doc = deepcopy(self.session.document)
            same_vault = foreign_access.header["vault_id"] == self.session.access.header["vault_id"]
            if payload.get("protocol") == 1:
                source = version_payload(blob, foreign_access, payload.get("id"))
                foreign_state = source["state"]
            else:
                model.validate(payload)
                foreign_state = payload["sync"]["state"] if payload["sync"] else sync_state.seed(payload, str(uuid.uuid4()))
            if same_vault:
                state = sync_state.merge(doc["sync"]["state"], foreign_state)
                doc = sync_state.project(doc, state)
                if payload.get("protocol") == 1:
                    doc["sync"]["seen"][payload["id"]] = {"digest": digest(blob), "vector": deepcopy(payload["state"]["vector"])}
            else:
                # Different namespaces: preserve every source variant as a separate imported record.
                categories = {}
                for key, variants in foreign_state["registers"].items():
                    kind, eid = key.split(":")
                    if kind == "category":
                        names = sorted({v for v in variants.values() if v is not None})
                        for name in names:
                            existing = next((cid for cid, label in doc["categories"].items() if label == name), None)
                            cid = existing or model.category(doc, name)
                            categories.setdefault(eid, cid)
                before = deepcopy(doc)
                for key, variants in foreign_state["registers"].items():
                    if not key.startswith("entry:"): continue
                    for value in {canonical(v): v for v in variants.values()}.values():
                        if "purged_at" in value: continue
                        values = {f: value[f] for f in model.FIELDS}
                        values["category"] = categories.get(value["category"])
                        eid = model.save_entry(doc, values)
                        if value["deleted_at"]:
                            doc["entries"][eid]["deleted_at"] = value["deleted_at"]
                # Include newly imported categories in causal changes too.
                before["categories"] = deepcopy(self.session.document["categories"])
                sync_state.track(before, doc, self.session.actor)
                if adopt_access:
                    raise SyncError("Другое хранилище импортируется с сохранением текущего доступа.")
            pending = doc["sync"]["pending"]
            if pending:
                self._preserve(unb64(pending["blob"]))
            doc["sync"]["pending"] = None
            doc["sync"]["published"] = None
            target = foreign_access if adopt_access else self.session.access
            doc["revision"] += 1
            self.session.store.commit(target, doc, previous_access=self.session.access if adopt_access else None)
            self.session.access, self.session.document = target, doc

        def cleanup_candidates(self, remote):
            self._require()
            current = self.session.document["sync"]["state"]
            protected = {dot for variants in sync_state.conflicts(current).values() for dot in variants}
            states = {}
            for version, blob in remote.items():
                if checked_envelope(blob)["header"] == self.session.access.header:
                    states[version] = version_payload(blob, self.session.access, version)["state"]
            def rank(item):
                version, state = item
                return sum(state["vector"].values()), version
            ordered = sorted(states.items(), key=rank)
            result = []
            for i, (version, state) in enumerate(ordered):
                dots = {dot for variants in state["registers"].values() for dot in variants}
                if dots & protected:
                    continue
                # Eight distinct immutable later witnesses must each causally cover this state.
                witnesses = [other for other, newer in ordered[i + 1:]
                             if sync_state.merge(state, newer) == newer and not sync_state.conflicts(newer)]
                if len(witnesses) >= 8:
                    result.append(version)
            # An old-access file is eligible only when its exact bytes were authenticated and
            # causally integrated before the access change, and eight current-access states
            # each cover that recorded causal context. Unresolved current conflicts retain it.
            if not sync_state.conflicts(current):
                seen = self.session.document["sync"]["seen"]
                for version, blob in remote.items():
                    if version in states or seen.get(version, {}).get("digest") != digest(blob):
                        continue
                    vector = seen[version]["vector"]
                    witnesses = [newer for other, newer in ordered if (sum(newer["vector"].values()), other) > (sum(vector.values()), version)
                                 and not sync_state.conflicts(newer)
                                 and all(newer["vector"].get(actor, 0) >= counter for actor, counter in vector.items())]
                    if len(witnesses) >= 8:
                        result.append(version)
            return result

        def exchange(self, transport):
            """Synchronous orchestration for tests/CLI; GUI splits I/O into cancellable workers."""
            self._require()
            for _ in range(4):
                remote = transport.fetch()
                pending = self.prepare(remote)
                if pending is None:
                    break
                blob = unb64(pending["blob"])
                confirmed = transport.publish(pending["id"], blob)
                self.acknowledge(pending["id"], confirmed)
            latest = transport.fetch()
            self.prepare(latest)
            for version in self.cleanup_candidates(latest):
                transport.delete(version)
            return len(sync_state.conflicts(self.session.document["sync"]["state"]))

    return SimpleNamespace(
        MAX_CLOUD=MAX_CLOUD,
        MAX_VERSIONS=MAX_VERSIONS,
        SyncEngine=SyncEngine,
        SyncError=SyncError,
        digest=digest,
        state_id=state_id,
        validate_metadata=validate_metadata,
        version_payload=version_payload,
    )


@cache
def sync_state_module():
    """State-based multi-value registers with a global causal context.

No clock wins, no tombstone expiry, no local preferences/drafts in the wire state.
Every actor is a new random ID per application session (safe when profiles are copied).
"""
    from copy import deepcopy
    from datetime import datetime
    import uuid
    import re

    canonical = crypto_module().canonical
    InvalidVault = errors_module().InvalidVault
    VaultError = errors_module().VaultError

    MAX_ACTORS = 4096
    MAX_REGISTERS = 50_000


    def identifier(value):
        try:
            if not isinstance(value, str) or str(uuid.UUID(value)) != value:
                raise InvalidVault()
        except (ValueError, TypeError, AttributeError):
            raise InvalidVault() from None
        return value


    def empty():
        return {"vector": {}, "registers": {}}


    def validate(state):
        valid_fields = model_module().valid_fields
        try:
            if not isinstance(state, dict) or set(state) != {"vector", "registers"}:
                raise InvalidVault()
            vector, registers = state["vector"], state["registers"]
            if not isinstance(vector, dict) or len(vector) > MAX_ACTORS or not isinstance(registers, dict) or len(registers) > MAX_REGISTERS:
                raise InvalidVault()
            for actor, counter in vector.items():
                identifier(actor)
                if type(counter) is not int or not 1 <= counter < 2**53:
                    raise InvalidVault()
            all_dots = set()
            for key, variants in registers.items():
                kind, eid = key.split(":")
                identifier(eid)
                if kind not in ("entry", "category", "category_parent", "category_color") or not isinstance(variants, dict) or not 1 <= len(variants) <= MAX_ACTORS:
                    raise InvalidVault()
                for dot, value in variants.items():
                    actor, counter = dot.split(":")
                    identifier(actor)
                    number = int(counter)
                    if str(number) != counter or not 1 <= number <= vector.get(actor, 0) or dot in all_dots:
                        raise InvalidVault()
                    all_dots.add(dot)
                    if kind == "category_color":
                        if value is not None and (not isinstance(value, str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", value)):
                            raise InvalidVault()
                    elif kind == "category_parent":
                        if value is not None:
                            identifier(value)
                    elif kind == "category":
                        if value is not None and (not isinstance(value, str) or not value.strip() or len(value) > 256):
                            raise InvalidVault()
                    elif isinstance(value, dict) and set(value) == {"purged_at"}:
                        if datetime.fromisoformat(value["purged_at"]).tzinfo is None:
                            raise InvalidVault()
                    else:
                        if not valid_fields(value, {"id", "category", "deleted_at", "updated_at"}) or value["id"] != eid:
                            raise InvalidVault()
                        if not value["title"].strip():
                            raise InvalidVault()
                        if value["category"] is not None:
                            identifier(value["category"])
                        for field in ("updated_at", "deleted_at"):
                            if value[field] is not None and datetime.fromisoformat(value[field]).tzinfo is None:
                                raise InvalidVault()
            return state
        except (ValueError, TypeError, KeyError, AttributeError):
            raise InvalidVault() from None


    def write(state, actor, key, value):
        identifier(actor)
        counter = state["vector"].get(actor, 0) + 1
        state["vector"][actor] = counter
        state["registers"][key] = {f"{actor}:{counter}": deepcopy(value)}
        validate(state)


    def shared(document):
        return {**{f"category:{k}": v for k, v in document["categories"].items()},
                **{f"category_parent:{k}": v for k, v in document.get("category_parents", {}).items()},
                **{f"category_color:{k}": v for k, v in document["settings"].get("category_colors", {}).items() if k in document["categories"]},
                **{f"entry:{k}": v for k, v in document["entries"].items()},
                **{f"entry:{k}": {"purged_at": v} for k, v in document["tombstones"].items()}}


    def seed(document, actor):
        result = empty()
        for counter, (key, value) in enumerate(sorted(shared(document).items()), 1):
            result["registers"][key] = {f"{actor}:{counter}": deepcopy(value)}
            result["vector"][actor] = counter
        return validate(result)


    def migrate_category_colors(document, actor):
        """Publish pre-update local colors once; a null register is an observed reset."""
        state = document["sync"]["state"]
        for cid, color in document["settings"].get("category_colors", {}).items():
            key = f"category_color:{cid}"
            if cid in document["categories"] and key not in state["registers"]:
                write(state, actor, key, color)


    def track(before, after, actor):
        if after.get("sync") is None:
            return
        state = after["sync"]["state"]
        a, b = shared(before), shared(after)
        for key in sorted(a.keys() | b.keys()):
            if a.get(key) == b.get(key):
                continue
            if is_conflicted(state["registers"].get(key, {})):
                raise VaultError("Сначала разрешите конфликт этой записи или категории.")
            write(state, actor, key, b.get(key))


    def _observed(dot, vector):
        actor, count = dot.split(":")
        return vector.get(actor, 0) >= int(count)


    def merge(left, right):
        validate(left)
        validate(right)
        result = empty()
        result["vector"] = {actor: max(left["vector"].get(actor, 0), right["vector"].get(actor, 0))
                            for actor in left["vector"].keys() | right["vector"].keys()}
        # A dot must have the same register/value everywhere; collisions are never guessed away.
        known = {}
        for state in (left, right):
            for key, variants in state["registers"].items():
                for dot, value in variants.items():
                    fingerprint = canonical([key, value])
                    if dot in known and known[dot] != fingerprint:
                        raise InvalidVault()
                    known[dot] = fingerprint
        for key in left["registers"].keys() | right["registers"].keys():
            a, b = left["registers"].get(key, {}), right["registers"].get(key, {})
            variants = {dot: deepcopy(value) for dot, value in a.items() if dot in b or not _observed(dot, right["vector"])}
            variants.update({dot: deepcopy(value) for dot, value in b.items() if dot in a or not _observed(dot, left["vector"])})
            if variants:
                result["registers"][key] = variants
        return validate(result)


    def conflicts(state):
        return {key: deepcopy(variants) for key, variants in state["registers"].items() if is_conflicted(variants)}


    def is_conflicted(variants):
        return len({canonical(value) for value in variants.values()}) > 1


    def project(document, state):
        """Keep a pre-existing local view for conflicts; all variants remain in state."""
        validate_document = model_module().validate
        result = deepcopy(document)
        result["categories"], result["category_parents"], result["entries"], result["tombstones"] = {}, {}, {}, {}
        for key, variants in state["registers"].items():
            kind, eid = key.split(":")
            if kind != "category":
                continue
            if is_conflicted(variants):
                result["categories"][eid] = document["categories"].get(eid, "Конфликт категории")
            elif (value := next(iter(variants.values()))) is not None:
                result["categories"][eid] = value
        for key, variants in state["registers"].items():
            kind, eid = key.split(":")
            if kind == "category_parent":
                parent = document.get("category_parents", {}).get(eid) if is_conflicted(variants) else next(iter(variants.values()))
                if parent is not None:
                    result["category_parents"][eid] = parent
            if kind != "entry":
                continue
            if is_conflicted(variants):
                if eid in document["entries"]:
                    result["entries"][eid] = deepcopy(document["entries"][eid])
                elif eid in document["tombstones"]:
                    result["tombstones"][eid] = document["tombstones"][eid]
            else:
                value = next(iter(variants.values()))
                if "purged_at" in value:
                    result["tombstones"][eid] = value["purged_at"]
                else:
                    result["entries"][eid] = deepcopy(value)
        colors = {cid: color for cid, color in document["settings"].get("category_colors", {}).items() if cid in result["categories"]}
        for key, variants in state["registers"].items():
            kind, cid = key.split(":")
            if kind != "category_color" or cid not in result["categories"] or is_conflicted(variants):
                continue
            color = next(iter(variants.values()))
            if color is None:
                colors.pop(cid, None)
            else:
                colors[cid] = color
        if colors or "category_colors" in result["settings"]:
            result["settings"]["category_colors"] = colors
        for record in result["entries"].values():
            if record["category"] not in result["categories"]:
                record["category"] = None
        result["sync"]["state"] = deepcopy(state)
        normalize_category_parents = model_module().normalize_category_parents
        normalize_category_parents(result)
        return validate_document(result)

    return SimpleNamespace(
        conflicts=conflicts,
        identifier=identifier,
        merge=merge,
        migrate_category_colors=migrate_category_colors,
        project=project,
        seed=seed,
        shared=shared,
        track=track,
        validate=validate,
        write=write,
    )


@cache
def vault_names_module():
    """Vault display names and human-readable Drive backup names."""
    from datetime import datetime, timezone
    import re

    VaultError = errors_module().VaultError


    def validate_name(value):
        if not isinstance(value, str) or not value.strip() or len(value) > 100 or any(ord(c) < 32 for c in value):
            raise VaultError("Название хранилища должно содержать от 1 до 100 символов без управляющих знаков.")
        return value.strip()


    def backup_name(name, moment=None):
        name = re.sub(r'[<>:"/\\|?*]', '_', validate_name(name))
        stamp = (moment or datetime.now(timezone.utc)).astimezone(timezone.utc).strftime('%Y-%m-%d-%H:%M:%S')
        return f"{name}-Backup-{stamp}.pmvault"

    return SimpleNamespace(
        backup_name=backup_name,
        validate_name=validate_name,
    )
