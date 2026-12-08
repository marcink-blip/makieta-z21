# Makieta HO – sterowanie Z21

Aplikacja do projektowania i sterowania makietą kolejową z centralką **Roco Z21** i detektorami **Z21 Detector 10808 (RailCom)**.
Działa w przeglądarce (Mac, iPad, telefon). Serwer uruchamiasz na Macu w tej samej sieci co Z21.

## Instalacja na Macu (raz)

1. Zainstaluj **Node.js** (wersja LTS) ze strony nodejs.org.
2. Otwórz **Terminal** i wpisz:

   ```bash
   cd ~ && git clone https://github.com/marcink-blip/makieta-z21.git
   ```

   Jeśli macOS zaproponuje instalację „narzędzi wiersza poleceń” (git), zgódź się i po instalacji powtórz polecenie.
3. Jeśli masz już projekt z wcześniejszej wersji (paczka zip), skopiuj swój folder `data` do nowego folderu `~/makieta-z21/` – zachowasz plan, lokomotywy, zdjęcia i kalibracje.

## Uruchamianie

W Finderze otwórz folder `makieta-z21` (w katalogu domowym) i kliknij dwukrotnie **„Start Makieta.command”**.
Albo kliknij dwukrotnie **„Makieta HO”** (aplikacja z ikoną, w tym samym folderze). Można ją przeciągnąć do Docka lub zrobić jej alias na pulpicie (⌥⌘ + przeciągnięcie); musi zostać w folderze `makieta-z21`.
Skrypt sprawdzi aktualizacje na GitHubie, uruchomi serwer i otworzy przeglądarkę na http://localhost:8080.
Za pierwszym razem macOS może zapytać o zgodę na uruchomienie – wybierz „Otwórz”.

Zamiast dwukliku możesz też w Terminalu: `cd ~/makieta-z21 && node server/index.js`.

## Aktualizacje

- przy każdym starcie przez „Start Makieta.command” aplikacja pobiera najnowszą wersję sama,
- w trakcie pracy wybierz **Centralka → Aktualizacja aplikacji → Aktualizuj teraz**. Serwer uruchomi się ponownie, także po starcie przez `node server/index.js`. Strona odświeży się po wznowieniu połączenia,
- folder `data` nie jest częścią repozytorium, więc aktualizacja nigdy nie nadpisze Twojego projektu.

## Pierwsze kroki

1. **Centralka**: na start działa tryb *Symulator*, czyli wirtualna Z21 z dwoma detektorami. Gdy będziesz gotowy, przełącz na *Centralka Z21 w sieci* i wpisz IP (fabrycznie `192.168.0.111`).
2. **Projekt toru**: narysuj plan z gotowych elementów (tory, łuki, rozjazdy, skrzyżowania, semafory, kozły). Narzędziem ▦ zaznacz, które tory należą do którego odcinka izolowanego.
3. **Odcinki**: wpisz długość każdego odcinka w cm. Kliknij „Wykryj” i postaw lokomotywę na odcinku, żeby przypisać wejście detektora.
4. **Lokomotywy**: dodaj adresy i nazwy funkcji. Wykonaj kalibrację prędkości, żeby zatrzymania były dokładne.
5. **Sterowanie**: jeździsz, przełączasz zwrotnice, klikasz odcinek i ustawiasz STOP.

## Okna na pulpicie

Pulpit sterowania to plan makiety plus okna, które układasz sam:
- przycisk **Okna** nad planem włącza i wyłącza okna (pulpit jazdy, lokomotywy, zwrotnice, sygnały, odcinki, zdarzenia, automatyka, centralka). Pulpitów jazdy możesz otworzyć kilka – każdy dla innej lokomotywy;
- okno przenosisz, przeciągając jego nagłówek do lewej kolumny, prawej kolumny albo na dół (albo przyciskiem ✥ w nagłówku);
- strzałka zwija okno do samego nagłówka, × je zamyka;
- plan powiększasz kółkiem myszy lub przyciskami +/−, a przesuwasz, przeciągając go.

Układ okien zapamiętuje przeglądarka, więc Mac i iPad mogą mieć różne układy.

## Zdjęcia lokomotyw

W zakładce **Lokomotywy** kliknij „Wgraj zdjęcie”. Najlepiej sprawdza się boczne ujęcie na jednolitym albo przezroczystym tle (PNG). Zdjęcia są zmniejszane i zapisywane w `data/photos/`.

## Automatyczne zatrzymywanie na długich odcinkach

Odcinek ma jeden czujnik, więc program wie tylko, *kiedy* pociąg na niego wjechał. Resztę liczy:

```
czas do hamowania = (długość − margines − droga hamowania) / prędkość
```

- **Prędkość** (cm/s) pochodzi z kalibracji. Lokomotywa przejeżdża odcinek o znanej długości, a program mierzy czas.
- **Droga hamowania** jest liczona z CV4 dekodera albo zmierzona testem hamowania.
- Zmiana prędkości w trakcie dojazdu powoduje przeliczenie.
- Jeśli pociąg wjedzie na następny odcinek przed zatrzymaniem, dostaje natychmiastowy STOP.
- RailCom z detektora 10808 rozpoznaje, która lokomotywa jest na odcinku. Bez RailCom program śledzi pociąg po sąsiedztwie odcinków.

## Struktura

```
server/z21.js        protokół Z21 LAN (UDP 21105): jazda, funkcje, akcesoria, CV, detektory CAN, R-BUS
server/fake-z21.js   symulator centralki (ten sam protokół)
server/engine.js     automatyka: odcinki, śledzenie pociągów, hamowanie, wahadła, kalibracja
server/index.js      serwer HTTP + API + zdarzenia na żywo
shared/track.js      geometria toru i graf sąsiedztwa odcinków
public/              interfejs w przeglądarce
```

## Testy regresji

Uruchom `node --test` w katalogu projektu. Testy uruchamiają serwer i symulator Z21 z tymczasowym planem i danymi.

## Ograniczenia (wersja 0.1)

- Sygnał STOP działa w obu kierunkach jazdy na danym odcinku.
- Brak jeszcze rezerwacji tras i blokady sąsiednich odcinków (planowane).
- Odczyt CV w trybie POM wymaga dekodera z RailCom.
