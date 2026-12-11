# Rekonstrukce zdrojového balíku vojtamaur-web

Tento ZIP není kompletní statický snapshot webu. Je to malý zdrojový balík bez velkých veřejných assetů.

Balík obsahuje zdrojové soubory projektu, `download-assets.py`, `MEDIA_MANIFEST.json` a `MEDIA_SHA256SUMS.txt`. Velké assety z `public/images/`, `public/files/` a `public/rosetta/` a vybraná média z `public/demos/` obnoví downloader z místní kopie nebo zrcadla. Každý soubor ověří podle SHA-256 originálu v manifestu.

## Rychlá rekonstrukce

```bash
python download-assets.py
npm install
npm run build:web:strict
```

Na Windows může být potřeba spustit Python jako:

```bat
py download-assets.py
```

## Lokální kopírování z rozbaleného buildu

Skript se nejdřív pokusí najít assety lokálně. Pokud je zdrojový balík rozbalený například do hotového `dist/`, zkusí soubory zkopírovat z cest jako:

```text
images/...
files/...
demos/pf2026/last_mrtva.jpg
```

Teprve když lokální soubor chybí nebo nesedí SHA-256, zkouší síťové fallbacky z manifestu.

## Offline rekonstrukce z Compact USB

Rozbal Compact USB a jeho `source/vojtamaur-web-source.zip` třeba do
`USB/source/project/`. V adresáři s rozbalenými zdroji spusť:

```bash
python download-assets.py --offline
npm run build:usb:offline
```

Tento režim nepoužívá síť. Downloader nejdřív hledá ověřený originál. Když ho
nenajde, použije místní kopii podle druhého SHA-256 v `source/COMPACT_MEDIA.json`.
Pokud je rozbalený Compact jinde, zadej jeho kořen přes `--compact-root PATH`.
Náhradní soubory jsou uložené odděleně v `.compact-recovery/`. Při sestavení se
zkontrolují znovu a odkazy ve výsledném `dist/` míří na skutečný formát souboru.
Výsledný web nese zdrojový ZIP s původním manifestem i index kompaktních kopií.

Sestavení vyžaduje již dostupné Node.js závislosti a překladovou cache. Pro návrat
k originálům spusť běžné `python download-assets.py` s dostupnými zrcadly.

## Demos

Z `public/demos/` se přes manifest obnovují běžné rastrové obrázky, zvuk a video. Úplný seznam přípon pro konkrétní sestavení je v `assetExtensionsByDirectory` v `MEDIA_MANIFEST.json`. Mezi podporované formáty patří například JPEG, PNG, GIF, WebP, AVIF, WAV, FLAC, MP3, AVI, MP4 a WebM.

HTML, JS, CSS, SVG a soubory mimo seznam zůstávají ve zdrojovém ZIPu. Sestavení může v HTML nebo SVG přepsat odkazy. Downloader u médií kontroluje hash původního souboru a při neshodě místní kopie zkusí zrcadla.

Rosetta TXT se obnoví beze změny stejně jako ostatní assety. Pracovní `rosetta.json` z kořene repozitáře se nezveřejňuje ani nepřibaluje a k rekonstrukci není potřeba.

## Fallback mirrory

Každý soubor má v `MEDIA_MANIFEST.json` explicitní seznam URL. Výchozí pořadí:

```text
https://vojtamaur.cz
https://vojtamaur.neocities.org
https://vojtamaur.github.io/vojtamaur-web
ArDrive / Arweave deployment
```

Manifest odkazuje na statické soubory v `public/images/`, `public/files/`, `public/rosetta/` a na uvedené formáty v `public/demos/`.

## Ověření

Pouze ověření lokálních assetů bez kopírování nebo stahování:

```bash
python download-assets.py --verify
```

## Chybné hashe

Výchozí režim je přísný. Soubor s chybným SHA-256 se nepovažuje za platný asset.

Nouzové režimy:

```bash
python download-assets.py --interactive
python download-assets.py --keep-rejected
python download-assets.py --accept-bad-hash
```

`--interactive` se zeptá, jestli má použít soubor i přes chybný hash.

`--keep-rejected` uloží jeden odmítnutý kandidát do `_rejected-assets/` pro kontrolu.

`--accept-bad-hash` je nouzový režim. Výsledek pak není čistá rekonstrukce, ale kontaminovaný klon. Používat jen tehdy, když je cílem zachránit aspoň něco.

## Požadavky

- Python 3.9 nebo novější
- žádné Python závislosti
- Node/npm podle `package.json` projektu
