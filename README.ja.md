<!-- readme-sync source=README.md blob=25fa88102970a928e9a3f2e616d333967997f006 Generated from README.md by scripts/sync-readme-translations.ts. Manual fixes are kept on later syncs. -->
> [!CAUTION]
> **詐欺警告: Signet にトークンやコインは存在しません。** Signet の名前を使ったトークンやコインは、本プロジェクトとは一切関係ありません。「Signet を支援するから」といった理由で購入しないでください。

<div align="center">

<a href="https://signetai.sh/"><img src="public/banner-typography.png" alt="Signet AI"></a>

Signet は、AI エージェントに共有メモリを与えます。メモリ、システムプロンプト、トランスクリプト、組織のナレッジ、シークレットを、お使いの AI ツールやモデルの間で保存・同期・共有できます。

<a href="https://github.com/Signet-AI/signetai/releases"><img src="https://img.shields.io/github/v/release/Signet-AI/signetai?include_prereleases&style=for-the-badge" alt="GitHub release"></a>
<a href="https://www.npmjs.com/package/signetai"><img src="https://img.shields.io/npm/v/signetai?style=for-the-badge" alt="npm"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache%202.0-blue.svg?style=for-the-badge" alt="Apache-2.0 License"></a>

[クイックスタート](#クイックスタート) · [仕組み](#仕組み) · [Harnesses](#harnesses) · [ドキュメント](https://docs.signetai.sh/quickstart/) · [Discord](https://discord.gg/Psdeg7sQm7) · [X](https://x.com/signetmemory)

[English](README.md) · [Deutsch](README.de.md) · [한국어](README.ko.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md)

<sub>このドキュメントは自動翻訳です。内容に相違がある場合は[英語版](README.md)が優先されます。</sub>

</div>

---

Signet は、エージェントのトランスクリプト、インポートしたファイル、接続したソースからメモリを保持します。バックグラウンドでは Dreaming と呼ばれるプロセスが、その履歴に含まれる人物・プロジェクト・事実・関係性のマップを構築し、維持します。それぞれの主張は、根拠となった証拠にリンクしています。

モデルやエージェントツールを乗り換えても、コンテキストはそのまま引き継がれます。ほとんどの Harness では、エージェントは各プロンプトの前に関連するメモリを受け取り、詳細が必要なときはメモリを元のソースまでたどれます。Signet は自分のマシン上でも、チーム向けのサーバーとしても実行できます。

## クイックスタート

インストール方法をどれか 1 つ選んでください。いずれの方法でも同じコンパイル済み Signet バイナリがインストールされます。npm パッケージと Bun パッケージは、対応するネイティブパッケージを通じてバイナリを取得します。

```bash
# macOS and Linux
curl -fsSL https://signetai.sh/install.sh | bash

# npm or Bun (Windows, macOS, Linux)
npm install -g signetai
bun add -g signetai
```

Windows x64 の場合は、PowerShell で以下を実行し、その後新しいウィンドウを開いて更新後の `PATH` を有効にしてください:

```powershell
iwr -useb https://signetai.sh/install.ps1 | iex
```

続いて、ワークスペースをセットアップします:

```bash
signet setup       # create a workspace, start the daemon, and open onboarding
signet status      # confirm the daemon is running
signet dashboard   # browse memory, sources, and settings
```

オンボーディングでは、エージェントの命名、Harness の接続、モデルプロバイダーの選択、ソースの追加を順に案内します。ブラウザのないマシンでは[ヘッドレスセットアップ](https://docs.signetai.sh/getting-started/setup/#headless-setup)を参照してください。以下をエージェントに貼り付けて、セットアップをエージェントに任せることもできます:

```
Install and fully configure Signet AI by following this guide exactly: https://signetai.sh/skill.md
```

対応プラットフォームは、Linux x64/arm64、macOS x64/arm64、Windows x64、[Docker](https://docs.signetai.sh/self-hosting/) です。詳細は[インストールガイド](https://docs.signetai.sh/getting-started/install/)を、既存インストールについては[アップグレードガイド](https://docs.signetai.sh/upgrading/)を参照してください。

> 日常的な利用には `stable` チャネルをおすすめします。`nightly` ビルド（`install.sh | bash -s -- --nightly`）には未リリースの変更が含まれており、壊れる可能性があります。

## 仕組み

**ソース**は、すでにお持ちのコンテキストを Signet に取り込みます。接続したソースはその場でインデックス化され、編集されることはありません。ファイルや Web ページは 1 回限りのインポートとして取り込めます（[対応ソースとフォーマット](#対応ソースとフォーマット)を参照）。インポートしたエージェントのトランスクリプトには、誰が・いつ・何を話したか、どこから来たかが保持されます。中断したインポートは再開でき、同じトランスクリプトを再インポートしても重複せず、トランスクリプトを JSONL としてエクスポートすることもできます。

**Dreaming** は、Signet が把握している内容を最新に保ちます。新しい証拠を既存のナレッジと合わせて読み、見つけた人物・プロジェクト・事実・関係性を結び付け、矛盾にフラグを立て、主張の変更を提案します。適用された変更には証拠が引用され、証拠そのものが書き換えられることはありません。締め切りや誰かの現在の役職など、時期によって変わる主張にはレビュー日を設定でき、改めて確認されます。ダッシュボードでは、Dreaming の各パスとその変更提案、ツール呼び出しを確認できます。

詳しくはこちら: [ソース](https://docs.signetai.sh/sources/) · [データポータビリティ](https://docs.signetai.sh/cli/data-portability/) · [Dreaming](https://docs.signetai.sh/pipeline/) · [ナレッジグラフ](https://docs.signetai.sh/knowledge-graph/) · [アーキテクチャ](https://docs.signetai.sh/architecture/)

### 対応ソースとフォーマット

|ソース|備考|
|---|---|
|Obsidian|1 つ以上の Vault 内の Markdown ノートをインデックス化し、ファイルの変更に合わせて再スキャンします。読み取り専用です。|
|GitHub|Issue、Pull Request、Discussion、選択した Markdown ドキュメント（コメントを含む）。|
|Notion|Notion インテグレーションと共有したページとデータベースエントリ。同期では変更のないページをスキップします。|
|Discord|ボットトークン、ボットゲートウェイへの常時接続、またはローカルの Discord デスクトップキャッシュを通じたサーバーのチャンネルとスレッド。|
|Web ページ|公開 URL を 1 回限りでインポートし、ページのメタデータ付きの読みやすい Markdown に変換します。|

|フォーマット|拡張子|
|---|---|
|テキストと Markdown|`.txt`, `.text`, `.md`, `.markdown`|
|HTML|`.html`, `.htm`|
|JSON|`.json`|
|CSV|`.csv`|
|Word|`.doc`, `.docx`, `.docm`|
|PowerPoint|`.ppt`, `.pptx`, `.ppsx`|
|Excel|`.xls`, `.xlsx`, `.xlsm`|
|OpenDocument|`.odt`, `.ods`, `.odp`|
|リッチテキスト形式|`.rtf`|
|EPUB|`.epub`|
|PDF|`.pdf`|

## Harnesses

Harness とは、エージェントが動作するアプリや環境のことです。Signet は各 Harness が備えるフック、プラグイン、拡張機能を通じて接続します。ライフサイクルフックを持つ Harness では、作業中はバックグラウンドでメモリを提供し、トランスクリプトを取り込み、フックイベントを送信するため、エージェントを乗り換えても一からやり直す必要はありません。Gemini CLI は MCP のみで接続するため、エージェントがメモリにアクセスするのは Signet のツールを呼び出したときだけです。Kimi Code のセッションフックとプロンプトフックは現在失敗します（[#2350](https://github.com/Signet-AI/signetai/issues/2350)）。

|Harness|統合方式|
|---|---|
|[Claude Code](https://code.claude.com/docs/en/overview)|Hooks + MCP|
|[Codex](https://github.com/openai/codex) と ChatGPT デスクトップ版|ネイティブプラグイン（フォールバックとして hooks/MCP）|
|[OpenCode](https://github.com/anomalyco/opencode)|プラグイン|
|[OpenClaw](https://github.com/openclaw/openclaw)|プラグイン|
|[Hermes Agent](https://github.com/NousResearch/hermes-agent)|メモリプロバイダープラグイン|
|[Kimi Code](https://github.com/MoonshotAI/kimi-cli)|Hooks + MCP、ACPX 推論|
|[Pi](https://pi.dev/)|拡張機能|
|[Oh My Pi](https://github.com/can1357/oh-my-pi)|拡張機能|
|[Gemini CLI](https://github.com/google-gemini/gemini-cli)|MCP + 生成された GEMINI.md|
|[ForgeCode](https://forgecode.dev/)|Hooks + MCP|
|[Muse Code](https://dev.meta.ai/docs/muse-code)|Hooks + MCP|

エージェント同士が Signet を通じて[メッセージをやり取り](https://docs.signetai.sh/hooks/#cross-agent-notifications)することもできます。メッセージは永続的に保存され、受信側の次のセッションまたはプロンプトの開始時に届きます。

お使いの Harness が見当たらない場合は、[Issue を起票](https://github.com/Signet-AI/signetai/issues)してください。セットアップ方法については [Harness ガイド](https://docs.signetai.sh/harnesses/)を参照してください。

## ダッシュボードとデスクトップ

<img src="public/dashboard-home.webp" alt="Signet ダッシュボードのホーム画面。デイリーブリーフ、最近保存されたメモリ、アクティビティ、システムの状態が表示されています">

ダッシュボードでは、メモリの閲覧、ソースやエージェントの接続、設定の変更、Dreaming の動作確認を行えます。Signet が把握している人物・プロジェクト・主張のグラフに加え、接続したモデルでメモリをもとに回答し、使用した証拠を引用する **Ask Signet** チャットを備えています。

ブラウザでは `signet dashboard` で開けます。macOS（arm64 と x64）、Linux x64、Windows x64 向けのデスクトップアプリは、各 [GitHub リリース](https://github.com/Signet-AI/signetai/releases)に添付されています。ソースからビルドしてインストールする場合は、次を実行します:

```bash
signet desktop install
```

## メモリの確認と信頼性

- **出所（プロビナンス）:** 想起の結果にはソースが付いているため、エージェントは元の証拠を開けます。
- **主張のトレース:** Signet がなぜそう判断しているのかを問い合わせると、主張の履歴、競合する主張、ソースの該当箇所を CLI、API、MCP から確認できます。
- **エージェントスコープ:** メモリはエージェントごとにスコープが分かれています。[エージェントスコープ](https://docs.signetai.sh/knowledge-graph/#agent-scope)を参照してください。
- **シークレット:** シークレットは暗号化して保存され、マスターキーは OS のキーリングに保管されます。キーリングが利用できないホストでは代わりに互換キーを使い、プロバイダーのヘルスはこれを degraded と報告します。キーリングを使うストアでは、キーリングがロックされているか見つからない場合、フォールバックせずエラーになります。キーリングをバックアップ計画に含めてください。詳細は[シークレット](https://docs.signetai.sh/secrets/)を参照してください。
- **認証情報:** API キーなど、既知の認証情報の形式に一致するテキストは、想起とコンテキストの結果では伏せ字になります。
- **保護ステータス:** `signet status --json` と API は、ワークスペースの各部分の保護の根拠と、復元が検証済みかどうかを報告します。[Workspace v2](https://docs.signetai.sh/workspace-v2/) を参照してください。

## テレメトリ

テレメトリは、有効にするまでオフです。セットアップとダッシュボードで一度だけ確認され、CLI のプロンプトの既定値は「いいえ」です。同意すると、Signet は匿名の使用データを送信します。インストール数とバージョン数、機能と Harness の利用状況、プロバイダーごとのトークン数とコストの合計、クラッシュレポートです。使用状況イベントには、メモリの内容、プロンプト、応答、検索クエリは含まれません。クラッシュレポートには、ホームパスを取り除いたエラーメッセージとスタックの行が含まれます。すべてのイベントはワークスペース内のログにも書き込まれるため、何が送信されたのかを正確に確認できます。

npm パッケージは、インストール時に匿名のインストールカウントを 1 回送信します。スキップするには、インストール前に `SIGNET_TELEMETRY_OPTOUT=1` を設定してください。後から拒否するには `signet telemetry off` を実行します。詳細は[テレメトリ](https://docs.signetai.sh/analytics/)を参照してください。

## ドキュメント

[クイックスタート](https://docs.signetai.sh/quickstart/) · [CLI](https://docs.signetai.sh/cli/) · [設定](https://docs.signetai.sh/configuration/) · [ダッシュボード](https://docs.signetai.sh/dashboard/) · [Harnesses](https://docs.signetai.sh/harnesses/) · [フック](https://docs.signetai.sh/hooks/) · [スキル](https://docs.signetai.sh/skills/) · [シークレット](https://docs.signetai.sh/secrets/) · [認証](https://docs.signetai.sh/auth/) · [SDK](https://docs.signetai.sh/sdk/) · [API](https://docs.signetai.sh/api/) · [セルフホスティング](https://docs.signetai.sh/self-hosting/) · [ベンチマーク](https://docs.signetai.sh/benchmarking/) · [ロードマップ](ROADMAP.md) · [リポジトリマップ](repo.map.yaml)

## 開発

```bash
git clone https://github.com/Signet-AI/signetai.git
cd signetai

bun install
bun run build
bun run test
bun run lint
```

ルートの `package.json`（`packageManager`）で指定されたバージョン以上の Bun と、rustup で導入した Rust ツールチェーンが必要です。開発は macOS または Linux で行ってください。ビルド、テスト、CI チェックについては [CONTRIBUTING.md](CONTRIBUTING.md) を、実際のメモリに触れずに開発用デーモンを起動する方法については [AGENTS.md](AGENTS.md) を参照してください。

## コントリビューティング

オープンソースへの参加が初めての方は、まず [Your First PR](https://docs.signetai.sh/first-pr/) から始めてください。コーディング規約とプロジェクト構成については [CONTRIBUTING.md](CONTRIBUTING.md) を参照してください。大きな機能をコントリビュートする前に Issue を起票し、AI 支援による成果物を提出する前に [AI Policy](AI_POLICY.md) をお読みください。

## Star History

<a href="https://star-history.com/#Signet-AI/signetai&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Signet-AI/signetai&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Signet-AI/signetai&type=Date" />
    <img alt="Signet-AI/signetai のスター履歴チャート" src="https://api.star-history.com/svg?repos=Signet-AI/signetai&type=Date" />
  </picture>
</a>

## コントリビューター

愛を込めて、次の皆さんとともに作られています。

<a href="https://github.com/NicholaiVogel"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/217880623?v=4&s=48" width="48" height="48" alt="NicholaiVogel" title="NicholaiVogel" /></a> <a href="https://github.com/aaf2tbz"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/260091788?v=4&s=48" width="48" height="48" alt="aaf2tbz" title="aaf2tbz" /></a> <a href="https://github.com/Ostico"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/8008416?v=4&s=48" width="48" height="48" alt="Ostico" title="Ostico" /></a> <a href="https://github.com/BusyBee3333"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/241850310?v=4&s=48" width="48" height="48" alt="BusyBee3333" title="BusyBee3333" /></a> <a href="https://github.com/stephenwoska2-cpu"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/258141506?v=4&s=48" width="48" height="48" alt="stephenwoska2-cpu" title="stephenwoska2-cpu" /></a> <a href="https://github.com/PatchyToes"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/256889430?v=4&s=48" width="48" height="48" alt="PatchyToes" title="PatchyToes" /></a> <a href="https://github.com/ddasgupta4"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/ddasgupta4?v=4&s=48" width="48" height="48" alt="ddasgupta4" title="ddasgupta4" /></a> <a href="https://github.com/LeuciRemi"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/44776125?v=4&s=48" width="48" height="48" alt="LeuciRemi" title="LeuciRemi" /></a> <a href="https://github.com/nyashkn"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/1158551?v=4&s=48" width="48" height="48" alt="nyashkn" title="nyashkn" /></a> <a href="https://github.com/Alexi5000"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/135995822?v=4&s=48" width="48" height="48" alt="Alexi5000" title="Alexi5000" /></a> <a href="https://github.com/dragontvstaff"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/279829920?v=4&s=48" width="48" height="48" alt="dragontvstaff" title="dragontvstaff" /></a> <a href="https://github.com/maximhar"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/maximhar?v=4&s=48" width="48" height="48" alt="maximhar" title="maximhar" /></a> <a href="https://github.com/alcar2364"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/alcar2364?v=4&s=48" width="48" height="48" alt="alcar2364" title="alcar2364" /></a> <a href="https://github.com/noamsiegel"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/52804845?v=4&s=48" width="48" height="48" alt="noamsiegel" title="noamsiegel" /></a> <a href="https://github.com/lost-orchard"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/lost-orchard?v=4&s=48" width="48" height="48" alt="lost-orchard" title="lost-orchard" /></a> <a href="https://github.com/gpzack"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/271398594?v=4&s=48" width="48" height="48" alt="gpzack" title="gpzack" /></a> <a href="https://github.com/Jarvis-ORC-HPS"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/273477147?v=4&s=48" width="48" height="48" alt="Jarvis-ORC-HPS" title="Jarvis-ORC-HPS" /></a> <a href="https://github.com/nanookclaw"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/258741235?v=4&s=48" width="48" height="48" alt="nanookclaw" title="nanookclaw" /></a> <a href="https://github.com/quannon"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/5967?v=4&s=48" width="48" height="48" alt="quannon" title="quannon" /></a> <a href="https://github.com/arnavgoel17"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/136158339?v=4&s=48" width="48" height="48" alt="arnavgoel17" title="arnavgoel17" /></a> <a href="https://github.com/glen-tl"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/270518453?v=4&s=48" width="48" height="48" alt="glen-tl" title="glen-tl" /></a> <a href="https://github.com/mikemikimike"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/186855910?v=4&s=48" width="48" height="48" alt="mikemikimike" title="mikemikimike" /></a>
<br clear="left" />

## ライセンス

Apache-2.0 の下で公開されています。

---

[signetai.sh](https://signetai.sh) ·
[ドキュメント](https://docs.signetai.sh) ·
[ディスカッション](https://github.com/Signet-AI/signetai/discussions) ·
[Issues](https://github.com/Signet-AI/signetai/issues)
