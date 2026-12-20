<!-- readme-sync source=README.md blob=25fa88102970a928e9a3f2e616d333967997f006 Generated from README.md by scripts/sync-readme-translations.ts. Manual fixes are kept on later syncs. -->
> [!CAUTION]
> **사기 경고: Signet에는 토큰이나 코인이 없습니다.** Signet이라는 이름을 사용하는 모든 토큰과 코인은 이 프로젝트와 아무런 관련이 없습니다. Signet을 지원한다고 여기고 구매하지 마세요.

<div align="center">

<a href="https://signetai.sh/"><img src="public/banner-typography.png" alt="Signet AI"></a>

Signet은 AI 에이전트에 공유 메모리를 제공합니다. 메모리, 시스템 프롬프트, 대화 기록, 조직 지식, 시크릿을 사용 중인 AI 도구와 모델에 걸쳐 저장하고, 동기화하고, 공유할 수 있습니다.

<a href="https://github.com/Signet-AI/signetai/releases"><img src="https://img.shields.io/github/v/release/Signet-AI/signetai?include_prereleases&style=for-the-badge" alt="GitHub 릴리스"></a>
<a href="https://www.npmjs.com/package/signetai"><img src="https://img.shields.io/npm/v/signetai?style=for-the-badge" alt="npm"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache%202.0-blue.svg?style=for-the-badge" alt="Apache-2.0 라이선스"></a>

[빠른 시작](#빠른-시작) · [작동 방식](#작동-방식) · [Harnesses](#harnesses) · [문서](https://docs.signetai.sh/quickstart/) · [Discord](https://discord.gg/Psdeg7sQm7) · [X](https://x.com/signetmemory)

[English](README.md) · [Deutsch](README.de.md) · [한국어](README.ko.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md)

<sub>이 문서는 자동 번역본입니다. 내용이 다를 경우 [영어 원문](README.md)이 우선합니다.</sub>

</div>

---

Signet은 에이전트 대화 기록, 가져온 파일, 연결된 소스에서 메모리를 보관합니다. 백그라운드에서는 Dreaming이라는 프로세스가 그 기록 속 인물, 프로젝트, 사실, 관계의 맵을 만들고 유지합니다. 각 주장은 근거가 된 증거로 연결됩니다.

모델이나 에이전트 도구를 바꿔도 컨텍스트가 함께 따라옵니다. 대부분의 harness에서 에이전트는 프롬프트마다 관련 메모리를 미리 받고, 더 자세한 내용이 필요하면 메모리를 원본 소스까지 추적할 수 있습니다. Signet은 자신의 머신에서 실행할 수도 있고, 팀을 위한 서버로 실행할 수도 있습니다.

## 빠른 시작

설치 방법을 하나 고르세요. 모든 방법이 같은 컴파일된 Signet 바이너리를 설치하며, npm과 Bun 패키지는 플랫폼에 맞는 네이티브 패키지를 통해 바이너리를 받아옵니다.

```bash
# macOS and Linux
curl -fsSL https://signetai.sh/install.sh | bash

# npm or Bun (Windows, macOS, Linux)
npm install -g signetai
bun add -g signetai
```

Windows x64에서는 PowerShell에서 다음을 실행한 뒤, 새 창을 열어 업데이트된 `PATH`를 적용하세요:

```powershell
iwr -useb https://signetai.sh/install.ps1 | iex
```

그다음 워크스페이스를 설정합니다:

```bash
signet setup       # create a workspace, start the daemon, and open onboarding
signet status      # confirm the daemon is running
signet dashboard   # browse memory, sources, and settings
```

온보딩은 에이전트 이름 짓기, harness 연결, 모델 공급자 선택, 소스 추가를 차례로 안내합니다. 브라우저가 없는 머신에서는 [헤드리스 설정](https://docs.signetai.sh/getting-started/setup/#headless-setup)을 참고하세요. 다음 내용을 에이전트에 붙여넣어 설정을 에이전트에게 맡길 수도 있습니다:

```
Install and fully configure Signet AI by following this guide exactly: https://signetai.sh/skill.md
```

지원 플랫폼: Linux x64/arm64, macOS x64/arm64, Windows x64, [Docker](https://docs.signetai.sh/self-hosting/). 자세한 내용은 [설치 가이드](https://docs.signetai.sh/getting-started/install/)를, 기존 설치는 [업그레이드 가이드](https://docs.signetai.sh/upgrading/)를 참고하세요.

> 일상적인 사용에는 `stable` 채널을 권장합니다. `nightly` 빌드(`install.sh | bash -s -- --nightly`)에는 아직 출시되지 않은 작업이 포함되어 있어 동작이 깨질 수 있습니다.

## 작동 방식

**소스**는 이미 갖고 있는 컨텍스트를 Signet으로 가져옵니다. 연결된 소스는 제자리에서 색인되며 수정되지 않습니다. 파일과 웹페이지는 일회성 가져오기로 추가됩니다([지원 소스 및 형식](#지원-소스-및-형식) 참고). 가져온 에이전트 대화 기록에는 누가 언제 무엇을 말했고 어디에서 왔는지가 보존됩니다. 중단된 가져오기는 이어서 진행되고, 같은 대화 기록을 다시 가져와도 중복되지 않으며, 대화 기록을 JSONL로 내보낼 수도 있습니다.

**Dreaming**은 Signet이 아는 내용을 최신 상태로 유지합니다. 새 증거를 기존 지식과 함께 읽고, 찾아낸 인물, 프로젝트, 사실, 관계를 연결하고, 모순을 표시하고, 주장에 대한 변경을 제안합니다. 적용된 변경은 증거를 인용하며, 증거 자체는 절대 다시 쓰지 않습니다. 마감일이나 누군가의 현재 역할처럼 시간에 따라 바뀌는 주장에는 검토 날짜를 붙여 다시 확인되게 할 수 있습니다. 대시보드에서는 각 Dreaming 패스와 제안된 변경, 도구 호출을 볼 수 있습니다.

더 알아보기: [소스](https://docs.signetai.sh/sources/) · [데이터 이식성](https://docs.signetai.sh/cli/data-portability/) · [Dreaming](https://docs.signetai.sh/pipeline/) · [지식 그래프](https://docs.signetai.sh/knowledge-graph/) · [아키텍처](https://docs.signetai.sh/architecture/)

### 지원 소스 및 형식

|소스|비고|
|---|---|
|Obsidian|하나 이상의 볼트에 있는 Markdown 노트를 색인하고, 파일이 바뀌면 다시 스캔합니다. 읽기 전용입니다.|
|GitHub|이슈, 풀 리퀘스트, 디스커션, 선택한 Markdown 문서와 그 댓글.|
|Notion|Notion 통합과 공유된 페이지와 데이터베이스 항목. 동기화할 때 바뀌지 않은 페이지는 건너뜁니다.|
|Discord|봇 토큰, 상시 봇 게이트웨이 연결, 또는 로컬 Discord 데스크톱 캐시를 통한 서버 채널과 스레드.|
|웹페이지|공개 URL을 한 번 가져와 페이지 메타데이터가 포함된 읽기 쉬운 Markdown으로 추출합니다.|

|형식|확장자|
|---|---|
|텍스트와 Markdown|`.txt`, `.text`, `.md`, `.markdown`|
|HTML|`.html`, `.htm`|
|JSON|`.json`|
|CSV|`.csv`|
|Word|`.doc`, `.docx`, `.docm`|
|PowerPoint|`.ppt`, `.pptx`, `.ppsx`|
|Excel|`.xls`, `.xlsx`, `.xlsm`|
|OpenDocument|`.odt`, `.ods`, `.odp`|
|서식 있는 텍스트(RTF)|`.rtf`|
|EPUB|`.epub`|
|PDF|`.pdf`|

## Harnesses

Harness는 에이전트가 실행되는 앱 또는 환경입니다. Signet은 각 harness 고유의 훅, 플러그인, 확장을 통해 연결됩니다. 라이프사이클 훅이 있는 harness에서는 작업하는 동안 백그라운드에서 메모리를 공급하고, 대화 기록을 수집하고, 훅 이벤트를 보내므로 에이전트를 바꿔도 처음부터 다시 시작할 필요가 없습니다. Gemini CLI는 MCP로만 연결되므로, 에이전트는 Signet 도구를 호출할 때만 메모리에 접근합니다. Kimi Code의 세션 훅과 프롬프트 훅은 현재 실패합니다([#2350](https://github.com/Signet-AI/signetai/issues/2350)).

|Harness|통합 방식|
|---|---|
|[Claude Code](https://code.claude.com/docs/en/overview)|Hooks + MCP|
|[Codex](https://github.com/openai/codex) 및 ChatGPT 데스크톱|네이티브 플러그인, hooks/MCP 폴백|
|[OpenCode](https://github.com/anomalyco/opencode)|플러그인|
|[OpenClaw](https://github.com/openclaw/openclaw)|플러그인|
|[Hermes Agent](https://github.com/NousResearch/hermes-agent)|메모리 공급자 플러그인|
|[Kimi Code](https://github.com/MoonshotAI/kimi-cli)|Hooks + MCP, ACPX 추론|
|[Pi](https://pi.dev/)|확장|
|[Oh My Pi](https://github.com/can1357/oh-my-pi)|확장|
|[Gemini CLI](https://github.com/google-gemini/gemini-cli)|MCP + 생성된 GEMINI.md|
|[ForgeCode](https://forgecode.dev/)|Hooks + MCP|
|[Muse Code](https://dev.meta.ai/docs/muse-code)|Hooks + MCP|

에이전트는 Signet을 통해 [서로 메시지를 주고받을](https://docs.signetai.sh/hooks/#cross-agent-notifications) 수도 있습니다. 메시지는 영구적으로 저장되며, 받는 쪽의 다음 세션이나 프롬프트가 시작될 때 전달됩니다.

사용 중인 harness가 목록에 없나요? [이슈를 열어주세요](https://github.com/Signet-AI/signetai/issues). 설정 방법은 [harness 가이드](https://docs.signetai.sh/harnesses/)를 참고하세요.

## 대시보드와 데스크톱

<img src="public/dashboard-home.webp" alt="일일 브리프, 최근 저장된 메모리, 활동, 시스템 상태를 보여주는 Signet 대시보드 홈 화면">

대시보드에서는 메모리를 살펴보고, 소스와 에이전트를 연결하고, 설정을 바꾸고, Dreaming이 일하는 모습을 볼 수 있습니다. Signet이 아는 인물, 프로젝트, 주장의 그래프와 함께, 연결된 모델로 메모리를 바탕으로 답하고 사용한 증거를 인용하는 **Ask Signet** 채팅이 들어 있습니다.

브라우저에서는 `signet dashboard`로 엽니다. macOS(arm64 및 x64), Linux x64, Windows x64용 데스크톱 앱은 각 [GitHub 릴리스](https://github.com/Signet-AI/signetai/releases)에 첨부되어 있습니다. 소스에서 빌드해 설치하려면 다음을 실행하세요:

```bash
signet desktop install
```

## 메모리 검토 및 신뢰

- **출처(Provenance):** 회상 결과에는 소스가 함께 붙어 있어 에이전트가 원본 증거를 열어 볼 수 있습니다.
- **주장 추적(claim traces):** Signet이 왜 어떤 내용을 믿는지 물으면 CLI, API, MCP를 통해 주장의 이력, 경합하는 주장, 원본 구절을 확인할 수 있습니다.
- **에이전트 범위:** 메모리는 에이전트별로 범위가 나뉩니다. [에이전트 범위](https://docs.signetai.sh/knowledge-graph/#agent-scope)를 참고하세요.
- **시크릿:** 시크릿은 암호화되어 저장되며, 마스터 키는 OS 키링에 보관됩니다. 키링을 사용할 수 없는 호스트에서는 호환 키를 대신 사용하며, 공급자 상태는 이를 degraded로 보고합니다. 키링을 사용하는 저장소에서는 키링이 잠겨 있거나 없으면 대체하지 않고 오류가 됩니다. 키링을 백업 계획에 포함하세요. 자세한 내용은 [시크릿](https://docs.signetai.sh/secrets/) 문서를 참고하세요.
- **자격 증명:** API 키처럼 알려진 자격 증명 형식과 일치하는 텍스트는 회상 및 컨텍스트 결과에서 가려집니다.
- **보호 상태:** `signet status --json`과 API는 워크스페이스 각 부분의 보호 근거와 복원이 검증되었는지를 보고합니다. [Workspace v2](https://docs.signetai.sh/workspace-v2/)를 참고하세요.

## 텔레메트리

텔레메트리는 직접 켜기 전까지 꺼져 있습니다. 설정과 대시보드에서 한 번 묻고, CLI 질문의 기본값은 "아니요"입니다. 동의하면 Signet은 익명 사용 데이터를 보냅니다. 설치 및 버전 수, 기능과 harness 사용 현황, 공급자별 토큰 및 비용 합계, 크래시 리포트입니다. 사용 이벤트에는 메모리 내용, 프롬프트, 응답, 검색어가 포함되지 않습니다. 크래시 리포트에는 홈 경로를 제거한 오류 메시지와 스택 줄이 포함됩니다. 모든 이벤트는 워크스페이스의 로그에도 기록되므로 무엇이 전송됐는지 정확히 확인할 수 있습니다.

npm 패키지는 설치할 때 익명 설치 카운트를 한 번 보냅니다. 건너뛰려면 설치 전에 `SIGNET_TELEMETRY_OPTOUT=1`을 설정하세요. 나중에 거부하려면 `signet telemetry off`를 실행하세요. 자세한 내용은 [텔레메트리](https://docs.signetai.sh/analytics/)를 참고하세요.

## 문서

[빠른 시작](https://docs.signetai.sh/quickstart/) · [CLI](https://docs.signetai.sh/cli/) · [설정](https://docs.signetai.sh/configuration/) · [대시보드](https://docs.signetai.sh/dashboard/) · [Harnesses](https://docs.signetai.sh/harnesses/) · [훅](https://docs.signetai.sh/hooks/) · [스킬](https://docs.signetai.sh/skills/) · [시크릿](https://docs.signetai.sh/secrets/) · [인증](https://docs.signetai.sh/auth/) · [SDK](https://docs.signetai.sh/sdk/) · [API](https://docs.signetai.sh/api/) · [셀프 호스팅](https://docs.signetai.sh/self-hosting/) · [벤치마크](https://docs.signetai.sh/benchmarking/) · [로드맵](ROADMAP.md) · [저장소 맵](repo.map.yaml)

## 개발

```bash
git clone https://github.com/Signet-AI/signetai.git
cd signetai

bun install
bun run build
bun run test
bun run lint
```

루트 `package.json`의 `packageManager`에 고정된 버전 이상의 Bun과, rustup으로 설치한 Rust 툴체인이 필요합니다. 개발은 macOS 또는 Linux에서 하세요. 빌드, 테스트, CI 검사는 [CONTRIBUTING.md](CONTRIBUTING.md)에, 실제 메모리를 건드리지 않고 개발용 데몬을 실행하는 방법은 [AGENTS.md](AGENTS.md)에 설명되어 있습니다.

## 기여하기

오픈 소스가 처음이라면 [첫 번째 PR](https://docs.signetai.sh/first-pr/)부터 시작해 보세요. 코드 컨벤션과 프로젝트 구조는 [CONTRIBUTING.md](CONTRIBUTING.md)를 참고하세요. 큰 기능을 기여하기 전에는 이슈를 먼저 열어주시고, AI를 활용한 작업을 제출하기 전에는 [AI Policy](AI_POLICY.md)를 읽어주세요.

## Star History

<a href="https://star-history.com/#Signet-AI/signetai&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Signet-AI/signetai&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Signet-AI/signetai&type=Date" />
    <img alt="Signet-AI/signetai의 스타 히스토리 차트" src="https://api.star-history.com/svg?repos=Signet-AI/signetai&type=Date" />
  </picture>
</a>

## 기여자

사랑을 담아 만들었습니다...

<a href="https://github.com/NicholaiVogel"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/217880623?v=4&s=48" width="48" height="48" alt="NicholaiVogel" title="NicholaiVogel" /></a> <a href="https://github.com/aaf2tbz"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/260091788?v=4&s=48" width="48" height="48" alt="aaf2tbz" title="aaf2tbz" /></a> <a href="https://github.com/Ostico"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/8008416?v=4&s=48" width="48" height="48" alt="Ostico" title="Ostico" /></a> <a href="https://github.com/BusyBee3333"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/241850310?v=4&s=48" width="48" height="48" alt="BusyBee3333" title="BusyBee3333" /></a> <a href="https://github.com/stephenwoska2-cpu"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/258141506?v=4&s=48" width="48" height="48" alt="stephenwoska2-cpu" title="stephenwoska2-cpu" /></a> <a href="https://github.com/PatchyToes"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/256889430?v=4&s=48" width="48" height="48" alt="PatchyToes" title="PatchyToes" /></a> <a href="https://github.com/ddasgupta4"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/ddasgupta4?v=4&s=48" width="48" height="48" alt="ddasgupta4" title="ddasgupta4" /></a> <a href="https://github.com/LeuciRemi"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/44776125?v=4&s=48" width="48" height="48" alt="LeuciRemi" title="LeuciRemi" /></a> <a href="https://github.com/nyashkn"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/1158551?v=4&s=48" width="48" height="48" alt="nyashkn" title="nyashkn" /></a> <a href="https://github.com/Alexi5000"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/135995822?v=4&s=48" width="48" height="48" alt="Alexi5000" title="Alexi5000" /></a> <a href="https://github.com/dragontvstaff"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/279829920?v=4&s=48" width="48" height="48" alt="dragontvstaff" title="dragontvstaff" /></a> <a href="https://github.com/maximhar"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/maximhar?v=4&s=48" width="48" height="48" alt="maximhar" title="maximhar" /></a> <a href="https://github.com/alcar2364"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/alcar2364?v=4&s=48" width="48" height="48" alt="alcar2364" title="alcar2364" /></a> <a href="https://github.com/noamsiegel"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/52804845?v=4&s=48" width="48" height="48" alt="noamsiegel" title="noamsiegel" /></a> <a href="https://github.com/lost-orchard"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/lost-orchard?v=4&s=48" width="48" height="48" alt="lost-orchard" title="lost-orchard" /></a> <a href="https://github.com/gpzack"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/271398594?v=4&s=48" width="48" height="48" alt="gpzack" title="gpzack" /></a> <a href="https://github.com/Jarvis-ORC-HPS"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/273477147?v=4&s=48" width="48" height="48" alt="Jarvis-ORC-HPS" title="Jarvis-ORC-HPS" /></a> <a href="https://github.com/nanookclaw"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/258741235?v=4&s=48" width="48" height="48" alt="nanookclaw" title="nanookclaw" /></a> <a href="https://github.com/quannon"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/5967?v=4&s=48" width="48" height="48" alt="quannon" title="quannon" /></a> <a href="https://github.com/arnavgoel17"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/136158339?v=4&s=48" width="48" height="48" alt="arnavgoel17" title="arnavgoel17" /></a> <a href="https://github.com/glen-tl"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/270518453?v=4&s=48" width="48" height="48" alt="glen-tl" title="glen-tl" /></a> <a href="https://github.com/mikemikimike"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/186855910?v=4&s=48" width="48" height="48" alt="mikemikimike" title="mikemikimike" /></a>
<br clear="left" />

## 라이선스

Apache-2.0.

---

[signetai.sh](https://signetai.sh) ·
[문서](https://docs.signetai.sh) ·
[토론](https://github.com/Signet-AI/signetai/discussions) ·
[이슈](https://github.com/Signet-AI/signetai/issues)
