#!/bin/bash
# Uruchamia aplikację Makieta HO na Macu (dwuklik w Finderze).
# Przy każdym starcie pobiera najnowszą wersję z GitHuba, potem startuje serwer.
# Po aktualizacji proces Node.js sam uruchamia ponownie serwer.
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "Nie znaleziono Node.js. Zainstaluj go ze strony https://nodejs.org (wersja LTS) i uruchom ten plik ponownie."
  read -r -p "Naciśnij Enter, aby zamknąć…"
  exit 1
fi

echo "Sprawdzam aktualizacje…"
if git pull --ff-only 2>&1; then echo "OK"; else echo "Nie udało się pobrać aktualizacji – uruchamiam obecną wersję."; fi
(sleep 2 && open "http://localhost:8080") &
exec node server/index.js
