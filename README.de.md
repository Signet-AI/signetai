<!-- readme-sync source=README.md blob=25fa88102970a928e9a3f2e616d333967997f006 Generated from README.md by scripts/sync-readme-translations.ts. Manual fixes are kept on later syncs. -->
> [!CAUTION]
> **Betrugswarnung: Signet hat keinen Token oder Coin.** Jeder Token oder Coin, der den Namen Signet trägt, hat nichts mit diesem Projekt zu tun. Kauf ihn nicht in dem Glauben, damit Signet zu unterstützen.

<div align="center">

<a href="https://signetai.sh/"><img src="public/banner-typography.png" alt="Signet AI"></a>

Signet gibt deinen KI-Agenten ein gemeinsames Gedächtnis. Damit speicherst, synchronisierst und teilst du Erinnerungen, System-Prompts, Transkripte, Organisationswissen und Secrets über die KI-Tools und -Modelle hinweg, die du nutzt.

<a href="https://github.com/Signet-AI/signetai/releases"><img src="https://img.shields.io/github/v/release/Signet-AI/signetai?include_prereleases&style=for-the-badge" alt="GitHub-Release"></a>
<a href="https://www.npmjs.com/package/signetai"><img src="https://img.shields.io/npm/v/signetai?style=for-the-badge" alt="npm"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache%202.0-blue.svg?style=for-the-badge" alt="Apache-2.0-Lizenz"></a>

[Schnellstart](#schnellstart) · [Wie es funktioniert](#wie-es-funktioniert) · [Harnesses](#harnesses) · [Dokumentation](https://docs.signetai.sh/quickstart/) · [Discord](https://discord.gg/Psdeg7sQm7) · [X](https://x.com/signetmemory)

[English](README.md) · [Deutsch](README.de.md) · [한국어](README.ko.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md)

<sub>Diese Übersetzung wurde automatisch erstellt. Bei Abweichungen gilt die [englische Version](README.md).</sub>

</div>

---

Signet bewahrt Erinnerungen aus deinen Agent-Transkripten, importierten Dateien und verbundenen Quellen auf. Im Hintergrund baut und pflegt ein Prozess namens Dreaming eine Karte der Personen, Projekte, Fakten und Beziehungen in diesem Verlauf. Jede Aussage verweist auf den Beleg, aus dem sie stammt.

Wenn du Modelle oder Agent-Tools wechselst, nimmst du deinen Kontext mit. In den meisten Harnesses bekommt dein Agent vor jedem Prompt die relevanten Erinnerungen und kann eine Erinnerung bis zu ihrer Quelle zurückverfolgen, wenn er mehr Details braucht. Du kannst Signet auf deinem eigenen Rechner betreiben oder als Server für dein Team.

## Schnellstart

Wähle eine Installationsmethode. Alle installieren dieselbe kompilierte Signet-Binary; die npm- und Bun-Pakete laden sie über ein passendes natives Paket.

```bash
# macOS and Linux
curl -fsSL https://signetai.sh/install.sh | bash

# npm or Bun (Windows, macOS, Linux)
npm install -g signetai
bun add -g signetai
```

Unter Windows x64 führe das in PowerShell aus und öffne anschließend ein neues Fenster, damit der aktualisierte `PATH` greift:

```powershell
iwr -useb https://signetai.sh/install.ps1 | iex
```

Richte dann einen Workspace ein:

```bash
signet setup       # create a workspace, start the daemon, and open onboarding
signet status      # confirm the daemon is running
signet dashboard   # browse memory, sources, and settings
```

Das Onboarding führt dich durch die Benennung deines Agenten, die Anbindung von Harnesses, die Wahl eines Modell-Providers und das Hinzufügen von Quellen. Auf einem Rechner ohne Browser siehe [Headless-Setup](https://docs.signetai.sh/getting-started/setup/#headless-setup). Du kannst die Einrichtung auch einem Agenten überlassen, indem du ihm Folgendes gibst:

```
Install and fully configure Signet AI by following this guide exactly: https://signetai.sh/skill.md
```

Unterstützte Plattformen: Linux x64/arm64, macOS x64/arm64, Windows x64 und [Docker](https://docs.signetai.sh/self-hosting/). Details findest du im [Installationshandbuch](https://docs.signetai.sh/getting-started/install/) und im [Upgrade-Handbuch](https://docs.signetai.sh/upgrading/) für bestehende Installationen.

> Für den täglichen Einsatz empfehlen wir den `stable`-Kanal. `nightly`-Builds (`install.sh | bash -s -- --nightly`) enthalten unveröffentlichte Änderungen und können kaputtgehen.

## Wie es funktioniert

**Quellen** bringen den Kontext, den du bereits hast, in Signet. Verbundene Quellen werden an Ort und Stelle indexiert und nie verändert. Dateien und Webseiten kommen über einen einmaligen Import hinzu (siehe [Unterstützte Quellen und Formate](#unterstützte-quellen-und-formate)). Importierte Agent-Transkripte behalten, wer was wann gesagt hat und woher es stammt. Ein unterbrochener Import wird fortgesetzt, ein erneuter Import desselben Transkripts erzeugt kein Duplikat, und du kannst Transkripte als JSONL wieder exportieren.

**Dreaming** hält das Wissen von Signet aktuell. Es liest neue Belege zusammen mit dem vorhandenen Wissen, verknüpft die gefundenen Personen, Projekte, Fakten und Beziehungen, markiert Widersprüche und schlägt Änderungen an Aussagen vor. Übernommene Änderungen zitieren ihre Belege, und die Belege selbst werden nie umgeschrieben. Eine zeitkritische Aussage, etwa eine Frist oder die aktuelle Rolle einer Person, kann ein Prüfdatum tragen, damit sie erneut geprüft wird. Das Dashboard zeigt jeden Dreaming-Durchlauf mit seinen vorgeschlagenen Änderungen und Tool-Aufrufen.

Mehr dazu: [Quellen](https://docs.signetai.sh/sources/) · [Datenportabilität](https://docs.signetai.sh/cli/data-portability/) · [Dreaming](https://docs.signetai.sh/pipeline/) · [Wissensgraph](https://docs.signetai.sh/knowledge-graph/) · [Architektur](https://docs.signetai.sh/architecture/)

### Unterstützte Quellen und Formate

|Quelle|Hinweise|
|---|---|
|Obsidian|Indexiert die Markdown-Notizen in einem oder mehreren Vaults und scannt sie bei Dateiänderungen erneut. Nur lesend.|
|GitHub|Issues, Pull Requests, Discussions und ausgewählte Markdown-Dokumente, jeweils mit Kommentaren.|
|Notion|Seiten und Datenbankeinträge, die mit einer Notion-Integration geteilt sind. Eine Synchronisierung überspringt unveränderte Seiten.|
|Discord|Server-Kanäle und Threads über ein Bot-Token, eine laufende Bot-Gateway-Verbindung oder deinen lokalen Discord-Desktop-Cache.|
|Webseiten|Einmaliger Import einer öffentlichen URL, extrahiert zu lesbarem Markdown mit Seiten-Metadaten.|

|Format|Erweiterungen|
|---|---|
|Text und Markdown|`.txt`, `.text`, `.md`, `.markdown`|
|HTML|`.html`, `.htm`|
|JSON|`.json`|
|CSV|`.csv`|
|Word|`.doc`, `.docx`, `.docm`|
|PowerPoint|`.ppt`, `.pptx`, `.ppsx`|
|Excel|`.xls`, `.xlsx`, `.xlsm`|
|OpenDocument|`.odt`, `.ods`, `.odp`|
|Rich Text Format|`.rtf`|
|EPUB|`.epub`|
|PDF|`.pdf`|

## Harnesses

Ein Harness ist die App oder Umgebung, in der dein Agent läuft. Signet verbindet sich über die eigenen Hooks, Plugins oder Erweiterungen des jeweiligen Harness. Wo ein Harness Lifecycle-Hooks hat, stellt Signet im Hintergrund Gedächtnis bereit, erfasst Transkripte und sendet Hook-Ereignisse, während du arbeitest – so fängst du beim Wechsel des Agenten nicht von vorn an. Gemini CLI verbindet sich nur über MCP, daher erreicht der Agent das Gedächtnis nur, wenn er ein Signet-Tool aufruft. Die Session- und Prompt-Hooks von Kimi Code schlagen derzeit fehl ([#2350](https://github.com/Signet-AI/signetai/issues/2350)).

|Harness|Integration|
|---|---|
|[Claude Code](https://code.claude.com/docs/en/overview)|Hooks + MCP|
|[Codex](https://github.com/openai/codex) und ChatGPT Desktop|Natives Plugin, Hooks/MCP-Fallback|
|[OpenCode](https://github.com/anomalyco/opencode)|Plugin|
|[OpenClaw](https://github.com/openclaw/openclaw)|Plugin|
|[Hermes Agent](https://github.com/NousResearch/hermes-agent)|Memory-Provider-Plugin|
|[Kimi Code](https://github.com/MoonshotAI/kimi-cli)|Hooks + MCP, ACPX-Inferenz|
|[Pi](https://pi.dev/)|Erweiterung|
|[Oh My Pi](https://github.com/can1357/oh-my-pi)|Erweiterung|
|[Gemini CLI](https://github.com/google-gemini/gemini-cli)|MCP + generierte GEMINI.md|
|[ForgeCode](https://forgecode.dev/)|Hooks + MCP|
|[Muse Code](https://dev.meta.ai/docs/muse-code)|Hooks + MCP|

Agenten können sich über Signet auch [gegenseitig Nachrichten schicken](https://docs.signetai.sh/hooks/#cross-agent-notifications). Nachrichten werden dauerhaft gespeichert und kommen zu Beginn der nächsten Sitzung oder des nächsten Prompts des Empfängers an.

Dein Harness fehlt? [Öffne ein Issue](https://github.com/Signet-AI/signetai/issues). Zur Einrichtung findest du die [Harness-Anleitungen](https://docs.signetai.sh/harnesses/).

## Dashboard und Desktop

<img src="public/dashboard-home.webp" alt="Signet-Dashboard-Startansicht mit Tagesüberblick, kürzlich gespeicherten Erinnerungen, Aktivität und Systemstatus">

Im Dashboard durchsuchst du dein Gedächtnis, verbindest Quellen und Agenten, änderst Einstellungen und siehst Dreaming bei der Arbeit zu. Es enthält einen Graphen der Personen, Projekte und Aussagen, die Signet kennt, sowie einen **Ask Signet**-Chat, der mit einem verbundenen Modell aus deinem Gedächtnis antwortet und die verwendeten Belege zitiert.

Öffne es im Browser mit `signet dashboard`. Die Desktop-App für macOS (arm64 und x64), Linux x64 und Windows x64 hängt an jedem [GitHub-Release](https://github.com/Signet-AI/signetai/releases). Um sie stattdessen aus dem Quellcode zu bauen und zu installieren:

```bash
signet desktop install
```

## Gedächtnis prüfen und vertrauen

- **Herkunft:** Abrufergebnisse tragen ihre Quelle, sodass ein Agent den ursprünglichen Beleg öffnen kann.
- **Aussagen-Traces:** Du kannst fragen, warum Signet etwas glaubt, und bekommst den Verlauf der Aussage, konkurrierende Aussagen und Quellenpassagen – über die CLI, die API oder MCP.
- **Agent-Scope:** Gedächtnis ist pro Agent abgegrenzt; siehe [Agent-Scope](https://docs.signetai.sh/knowledge-graph/#agent-scope).
- **Secrets:** Secrets werden verschlüsselt gespeichert, mit dem Masterschlüssel im Keyring deines Betriebssystems. Auf einem Host ohne verfügbaren Keyring nutzt Signet stattdessen einen Kompatibilitätsschlüssel, und der Provider-Status meldet das als eingeschränkt (degraded). Sobald ein Store den Keyring nutzt, führt ein gesperrter oder fehlender Keyring zu einem Fehler, nicht zu einem Ausweichen. Nimm den Keyring in deinen Backup-Plan auf; siehe [Secrets](https://docs.signetai.sh/secrets/).
- **Zugangsdaten:** Text, der einem bekannten Format für Zugangsdaten entspricht, etwa ein API-Schlüssel, wird in Abruf- und Kontextergebnissen unkenntlich gemacht.
- **Schutzstatus:** `signet status --json` und die API melden die Schutznachweise für jeden Teil deines Workspace und ob eine Wiederherstellung geprüft wurde; siehe [Workspace v2](https://docs.signetai.sh/workspace-v2/).

## Telemetrie

Telemetrie ist aus, bis du sie einschaltest. Setup und Dashboard fragen einmal; die CLI-Abfrage steht standardmäßig auf Nein. Wenn du zustimmst, sendet Signet anonyme Nutzungsdaten: Installations- und Versionszahlen, Feature- und Harness-Nutzung, Token- und Kostensummen pro Provider sowie Crash-Berichte. Nutzungsereignisse enthalten keine Gedächtnisinhalte, Prompts, Antworten oder Suchanfragen. Crash-Berichte enthalten die Fehlermeldung und Stack-Zeilen, aus denen Home-Pfade entfernt sind. Jedes Ereignis wird zusätzlich in ein Log in deinem Workspace geschrieben, sodass du genau nachlesen kannst, was gesendet wurde.

Das npm-Paket sendet bei der Installation einmal eine anonyme Installationszählung. Setze vor der Installation `SIGNET_TELEMETRY_OPTOUT=1`, um sie zu überspringen. Mit `signet telemetry off` lehnst du später ab. Siehe [Telemetrie](https://docs.signetai.sh/analytics/).

## Dokumentation

[Quickstart](https://docs.signetai.sh/quickstart/) · [CLI](https://docs.signetai.sh/cli/) · [Konfiguration](https://docs.signetai.sh/configuration/) · [Dashboard](https://docs.signetai.sh/dashboard/) · [Harnesses](https://docs.signetai.sh/harnesses/) · [Hooks](https://docs.signetai.sh/hooks/) · [Skills](https://docs.signetai.sh/skills/) · [Secrets](https://docs.signetai.sh/secrets/) · [Auth](https://docs.signetai.sh/auth/) · [SDK](https://docs.signetai.sh/sdk/) · [API](https://docs.signetai.sh/api/) · [Self-Hosting](https://docs.signetai.sh/self-hosting/) · [Benchmarks](https://docs.signetai.sh/benchmarking/) · [Roadmap](ROADMAP.md) · [Repository-Übersicht](repo.map.yaml)

## Entwicklung

```bash
git clone https://github.com/Signet-AI/signetai.git
cd signetai

bun install
bun run build
bun run test
bun run lint
```

Du brauchst Bun in der Version, die im Root-`package.json` (`packageManager`) festgelegt ist, oder neuer, sowie eine Rust-Toolchain über rustup. Entwickle unter macOS oder Linux. [CONTRIBUTING.md](CONTRIBUTING.md) beschreibt Builds, Tests und CI-Prüfungen. [AGENTS.md](AGENTS.md) erklärt, wie du einen Entwicklungs-Daemon startest, ohne dein echtes Gedächtnis anzufassen.

## Mitwirken

Wenn du neu bei Open Source bist, starte mit [Deinem ersten PR](https://docs.signetai.sh/first-pr/). Für Code-Konventionen und die Projektstruktur siehe [CONTRIBUTING.md](CONTRIBUTING.md). Öffne ein Issue, bevor du wesentliche Features beiträgst, und lies die [KI-Richtlinien](AI_POLICY.md), bevor du KI-unterstützte Beiträge einreichst.

## Star History

<a href="https://star-history.com/#Signet-AI/signetai&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Signet-AI/signetai&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Signet-AI/signetai&type=Date" />
    <img alt="Star-History-Diagramm für Signet-AI/signetai" src="https://api.star-history.com/svg?repos=Signet-AI/signetai&type=Date" />
  </picture>
</a>

## Mitwirkende

Mit Liebe gemacht von...

<a href="https://github.com/NicholaiVogel"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/217880623?v=4&s=48" width="48" height="48" alt="NicholaiVogel" title="NicholaiVogel" /></a> <a href="https://github.com/aaf2tbz"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/260091788?v=4&s=48" width="48" height="48" alt="aaf2tbz" title="aaf2tbz" /></a> <a href="https://github.com/Ostico"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/8008416?v=4&s=48" width="48" height="48" alt="Ostico" title="Ostico" /></a> <a href="https://github.com/BusyBee3333"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/241850310?v=4&s=48" width="48" height="48" alt="BusyBee3333" title="BusyBee3333" /></a> <a href="https://github.com/stephenwoska2-cpu"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/258141506?v=4&s=48" width="48" height="48" alt="stephenwoska2-cpu" title="stephenwoska2-cpu" /></a> <a href="https://github.com/PatchyToes"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/256889430?v=4&s=48" width="48" height="48" alt="PatchyToes" title="PatchyToes" /></a> <a href="https://github.com/ddasgupta4"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/ddasgupta4?v=4&s=48" width="48" height="48" alt="ddasgupta4" title="ddasgupta4" /></a> <a href="https://github.com/LeuciRemi"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/44776125?v=4&s=48" width="48" height="48" alt="LeuciRemi" title="LeuciRemi" /></a> <a href="https://github.com/nyashkn"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/1158551?v=4&s=48" width="48" height="48" alt="nyashkn" title="nyashkn" /></a> <a href="https://github.com/Alexi5000"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/135995822?v=4&s=48" width="48" height="48" alt="Alexi5000" title="Alexi5000" /></a> <a href="https://github.com/dragontvstaff"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/279829920?v=4&s=48" width="48" height="48" alt="dragontvstaff" title="dragontvstaff" /></a> <a href="https://github.com/maximhar"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/maximhar?v=4&s=48" width="48" height="48" alt="maximhar" title="maximhar" /></a> <a href="https://github.com/alcar2364"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/alcar2364?v=4&s=48" width="48" height="48" alt="alcar2364" title="alcar2364" /></a> <a href="https://github.com/noamsiegel"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/52804845?v=4&s=48" width="48" height="48" alt="noamsiegel" title="noamsiegel" /></a> <a href="https://github.com/lost-orchard"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/lost-orchard?v=4&s=48" width="48" height="48" alt="lost-orchard" title="lost-orchard" /></a> <a href="https://github.com/gpzack"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/271398594?v=4&s=48" width="48" height="48" alt="gpzack" title="gpzack" /></a> <a href="https://github.com/Jarvis-ORC-HPS"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/273477147?v=4&s=48" width="48" height="48" alt="Jarvis-ORC-HPS" title="Jarvis-ORC-HPS" /></a> <a href="https://github.com/nanookclaw"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/258741235?v=4&s=48" width="48" height="48" alt="nanookclaw" title="nanookclaw" /></a> <a href="https://github.com/quannon"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/5967?v=4&s=48" width="48" height="48" alt="quannon" title="quannon" /></a> <a href="https://github.com/arnavgoel17"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/136158339?v=4&s=48" width="48" height="48" alt="arnavgoel17" title="arnavgoel17" /></a> <a href="https://github.com/glen-tl"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/270518453?v=4&s=48" width="48" height="48" alt="glen-tl" title="glen-tl" /></a> <a href="https://github.com/mikemikimike"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/186855910?v=4&s=48" width="48" height="48" alt="mikemikimike" title="mikemikimike" /></a>
<br clear="left" />

## Lizenz

Apache-2.0.

---

[signetai.sh](https://signetai.sh) ·
[Dokumentation](https://docs.signetai.sh) ·
[Diskussionen](https://github.com/Signet-AI/signetai/discussions) ·
[Issues](https://github.com/Signet-AI/signetai/issues)
