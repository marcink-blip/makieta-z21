#!/bin/bash
# Uruchamia aplikację Makieta HO na Macu (dwuklik w Finderze).
# Przy każdym starcie pobiera najnowszą wersję z GitHuba, potem startuje serwer.
# Przycisk „Aktualizuj” w aplikacji kończy serwer kodem 75 – wtedy skrypt pobiera nową wersję i uruchamia go ponownie.
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "Nie znaleziono Node.js. Zainstaluj go ze strony https://nodejs.org (wersja LTS) i uruchom ten plik ponownie."
  read -r -p "Naciśnij Enter, aby zamknąć…"
  exit 1
fi

export MAKIETA_LAUNCHER=1
while true; do
  echo "Sprawdzam aktualizacje…"
  if git pull --ff-only 2>&1; then echo "OK"; else echo "Nie udało się pobrać aktualizacji – uruchamiam obecną wersję."; fi
  (sleep 2 && open "http://localhost:8080") &
  node server/index.js
  code=$?
  if [ "$code" -ne 75 ]; then break; fi
  echo "Restart po aktualizacji…"
done
