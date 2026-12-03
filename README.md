> Ветка `v2`: исходники второй версии находятся в корне. Первая версия сохраняется в `main`. Релиз 2.0.0 пока является черновиком; пункты приёмки перечислены в [RELEASE_STATUS.md](RELEASE_STATUS.md).

# Password Manager 2.0.0

Windows, Android, сайт и локальная веб-версия используют совместимый зашифрованный формат PMVAULT v1. Мастер-пароль и ключ восстановления не передаются в Google Drive: синхронизируются зашифрованные данные.

## Установка и переход с 0.43.2

- Windows: запускаем `PasswordsManager.exe`. При первом запуске v2 копирует неиспользуемое хранилище из `%LOCALAPPDATA%\PersonalPasswordManager` в `%LOCALAPPDATA%\PersonalPasswordManagerV2`, проверяет копии и сохраняет исходные данные. Если старая версия открыта, сначала закрываем её. Уже существующий профиль v2 автоматически не перезаписывается.
- Portable: распаковываем весь `PasswordManager-portable.zip` и запускаем `PasswordManager.exe`. Данные находятся в `data` рядом с приложением; для переноса открываем зашифрованный экспорт `.pmvault`.
- Android: устанавливаем `PasswordManager-android.apk` поверх 0.43.2. Пакет `com.ramaifs.passwordmanager` сохранён, `versionCode` увеличен до 52, сертификат подписи совпадает с опубликованной 0.43.2. Перед обновлением сохраняем зашифрованный экспорт. При отказе Android не удаляем старое приложение до сохранения экспорта и ключа восстановления.
- Локальная веб-версия: распаковываем `PasswordManager-localweb.zip`, сохраняем `WebMainLocal.exe` и `WebMainLocal.html` рядом и запускаем EXE. Выбранный файл `.pmvault` сохраняется на диске.
- Сайт: `PasswordManager-web.zip` содержит `WebMain.html`; используем HTTPS и сохраняем существующую серверную конфигурацию Google OAuth. Публикация HTML не обновляет серверную часть автоматически.

Для отката Windows исходный профиль v1 остаётся на месте. Изменения, сделанные после перехода в v2, автоматически в него не копируются: сначала сохраняем зашифрованный экспорт актуального состояния. Не запускаем одновременно две версии для редактирования одного облачного хранилища.

## Исходники и сборка

В `source/pc/` ровно пять Python-файлов: `Main.py` (запуск и версия), `interface.py` (окна), `vault.py` (данные и шифрование), `cloud.py` (Google Drive), `updates.py` (обновления). Самопроверка находится в `tests/desktop_self_test.py`.

Используем Windows x64, Python 3.12 и версии из `requirements-lock.txt`:

Перед собственной сборкой сохраняем конфигурацию Google OAuth типа Desktop app в `source/pc/google-desktop.json`; файл исключён из Git. В папке для GitHub предоставлен только `google-desktop.example.json` с заглушками. Готовые официальные сборки уже содержат рабочую конфигурацию. Web OAuth client secret в клиентские файлы не добавляем.

```powershell
python -m venv .venv
.venv\Scripts\python -m pip install -r requirements-lock.txt
.venv\Scripts\python tools/build-desktop.py
.venv\Scripts\python tools/build-desktop-installer.py --makensis "C:/Program Files (x86)/NSIS/makensis.exe"
.venv\Scripts\python tools/build-localweb.py
.venv\Scripts\python tools/build-web.py
.venv\Scripts\python tools/build-web.py --local
```

Для Android задаём существующие SDK/JDK через `--sdk` и `--jdk`, а каталог имеющегося ключа через `--signing-dir`. Стандартный путь ключа — `private/android-signing`. Сборщик не создаёт замену ключа и отклоняет сертификат, отличный от опубликованной 0.43.2.

```powershell
python tools/build-android.py --sdk <Android-SDK> --jdk <JDK> --signing-dir <каталог-ключа>
python tests/test_release_security.py
python tests/test_localweb_shared_modules.py
python source/pc/Main.py --self-test output/source-check
```

В окружениях, запрещающих самораспаковку во временный каталог, `tools/build-desktop.py --onedir --output-dir <каталог>` позволяет отдельно проверить упакованный код. Это не заменяет проверку однофайлового установщика на целевой Windows.

`tools/package-release.py` собирает локальный кандидат из `output/candidate-2.0.0`, проверяет архивы и подписывает манифест имеющимся приватным ключом. Для Qt-исходников используем `--library-sources <каталог>` либо распаковываем предоставленный архив исходников библиотек в `release-materials/library-sources`. Приватный ключ подписи и его Windows-профиль восстанавливаем из собственной резервной копии; новый ключ вместо закреплённого автоматически не создаётся. Этот сценарий не публикует релиз.

Список ограничений и проверки защиты приведены в `SECURITY.md`. Сторонние лицензии — в `THIRD_PARTY_NOTICES.md` и `licenses/`.
