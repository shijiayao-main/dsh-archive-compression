# dsh-archive-compression

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md)

**DeepSeek Harness（DSH）のアーカイブ済みセッションを、プロジェクトと時間バケットごとに圧縮します。** 1–7 日は L1 のロスレス再パッケージ、7 日以降は L2–L5 の AI 要約を生成し、必要に応じて 3/5/7/15/30 日の待機後に自動アーカイブできます。セッションを削除することはなく、プロジェクトを統合することもなく、アーカイブ済みの非アクティブなセッションだけを処理します。

![Archive compression overview](docs/screenshots/overview.png)

> **不可逆性とプライバシー。** L2–L5 は、アーカイブ済みセッションの元のメッセージを AI 要約に置き換えます。既定の `backupMode="none"` はコピーを残さないため、圧縮後のテキストは復元できません。初回使用前に `keep` を設定すると、内容チェーン内の最初のバックアップが保持され、ページから復元できます。L2–L5 は抽出した単一セッションの内容を DSH で設定したモデルルートに送信します。L1 はモデルを呼び出しません。詳細：[privacy](docs/en/privacy.md) · [recovery](docs/en/recovery.md)。

## できること

- **L1 ロスレス再パッケージ（1–7 日）：** プレーンテキストの JSONL はバイト単位で同一のまま、zstd のフレーミングだけをヘッダーフレームとイベントフレームに再配置し、ディスク使用量を削減します。
- **L2–L5 の AI 要約（7 日以上前、週/月/四半期/年のバケット）：** メッセージを構造化された要約（タイトル、要約、要点、決定、関連ファイル、好み、未完了項目）に置き換えます。古いセッションほど出力は短くなります。
- **自動アーカイブ（既定で無効）：** 3/5/7/15/30 日の待機後、DSH 公式のアーカイブ機能を使ってアイドル状態のセッションをアクティブ一覧から外します。任意で自動圧縮と連携できます。
- **結果の可視化：** ページにはアーカイブ使用量、圧縮前のサイズ、節約量（ロスレス再パッケージと AI 要約の内訳）、バックアップ使用量が表示されます。要約の表示と再生成、バックアップの復元もできます。

しないこと：セッションの削除、DSH アーカイブの迂回、プロジェクトをまたぐバケットの統合、サブエージェント/ブランチセッションの処理（v1）、実行中のジョブのキャンセル、クラウドへの同期。

## インストールと有効化

- **プラグインマーケットまたは GitHub のソース：** DSH Desktop で **Plugins → Plugin Market** を開き、Archive compression（归档压缩 / 歸檔壓縮 / アーカイブ圧縮）を検索します。または `dsh plugin add github:shijiayao-main/dsh-archive-compression` を実行します。DSH Desktop が使用するプロファイルと異なる場合は `--profile <name>` を追加してください。
- **ローカルの `.tgz`：** ビルド済みパッケージを Plugins ページから、または `plugin_manager` 経由でインストールします。ビルドは `pnpm install --store-dir ./pnpm-store && pnpm build && pnpm pack` で行います。
- インストールまたは更新後は、**DSH Desktop を完全に終了して再度開いてください**。ページを再読み込みしても古いクライアントモジュールが残る場合があります。ページタイトルの横に表示されるバージョンで、実行中のビルドを確認できます。
- **Settings → アーカイブ圧縮** を開くか、サイドバーのアーカイブ圧縮の項目をクリックします。

必要条件：DSH `0.4.0-rc.1` ベースライン（`engines.dsh: ">=0.4.0-rc.1 <0.5.0-0"`）、Node.js `^22.19.0 || >=24.0.0`（Node 24.21.0 で検証済み、Node 22 の zstd は未検証）、Apache-2.0、プラグインのバージョン 0.3.0。セットアップの詳細：[install](docs/en/install.md)。

## クイックスタート

1. **Settings → アーカイブ圧縮 → 設定** を開き、**バックアップモード** を **バックアップを残す（keep）** に設定します（初回使用時は推奨）。
2. **圧縮 → スキャンプレビュー** を開いて目的の候補を選択し、**圧縮を開始 → 圧縮を確認** を実行します。確認するまで何も実行されません。
3. **概要** では使用量と節約量を確認できます。**セッション** では「プロジェクト → バケット → セッション」の順に一覧表示し、検索/フィルター、要約、バックアップの復元が利用できます。**設定** には自動アーカイブ、圧縮のスイッチ、バックアップモードがあります。
4. 任意：**自動アーカイブ**（3/5/7/15/30 日の待機）と **アーカイブ済みセッションを自動で圧縮** を有効にします。自動圧縮は抽出した内容をモデルルートに送信し、既定では無効です。

## 圧縮の仕組み

| 最終アクティビティからの経過 | レベル | アクション | モデルを呼ぶ |
|---|---|---|---|
| < 1 日 | L0 | スキップ（新しすぎる） | いいえ |
| 1 日 – < 7 日 | L1 | ロスレス再パッケージ | いいえ |
| 7 – < 30 日 | L2 | 週次の AI 要約（軽） | はい |
| 30 – < 90 日 | L3 | 月次の AI 要約（中） | はい |
| 90 – < 365 日 | L4 | 四半期の AI 要約（重） | はい |
| ≥ 365 日 | L5 | 年次の AI 要約（最小） | はい |

- 処理単位は 1 セッションです。バケットは異なるプロジェクトを統合しません。圧縮は冪等で、処理済みのセッションを再スキャンすると `UP_TO_DATE` を返し、モデルの呼び出しも書き込みも行いません。
- 利用可能なモデルルートがない場合、L2–L5 の候補はブロックされずに L1 ロスレス再パッケージへフォールバックします。後から再スキャンすると要約にアップグレードできます。
- 書き換えられるのはアーカイブ済みの非アクティブなセッションのみです。新しいスキャンは計画を再検証し、バケットまたは内容が変わった場合は再確認が必要です。
- AI への入力は、40,000 文字の予算内で選択された構造化された証拠であり、生のログではありません。要約ダイアログには抽出文字数/送信文字数、切り詰めの有無、トークン使用量が表示されます。失敗時はエラーを記録し、書きかけのセッションログを残すことはありません。

## 言語

- プラグインのページ、プラグインのメタデータ、このランディング README は **English、简体中文、日本語** に対応しています。詳細なリファレンスドキュメントは English と 简体中文 で提供されています。
- インターフェースは DSH の **Settings → General → Language** に従います。English、简体中文、日本語 は DSH 内蔵または言語パックで提供されます。それ以外の DSH 言語を選ぶと、プラグインの UI は英語にフォールバックします。

## スクリーンショット

実際にビルドしたクライアント + 合成サンプルデータ（実際の会話は含みません）：[overview](docs/screenshots/overview.png) · [compression confirm](docs/screenshots/confirm.png) · [sessions](docs/screenshots/sessions.png) · [settings](docs/screenshots/settings.png) · [digest](docs/screenshots/digest.png)。`screenshots.json` はプラグインマーケット向けにこれらを一覧にしています。

## 既知の制限

| 領域 | 現状 | 影響 |
|---|---|---|
| 不可逆 | L2–L5 は原文を置き換えます。既定の `backupMode="none"` はバックアップを残しません | 初回使用前に `keep` を設定するか、自分でバックアップしてください |
| 実際の DSH Desktop での新 UI | 0.3.0 は、実際の DSH Desktop のページ内でインストールして再起動した後の再検証が行われていません | 自動テストとヘッドレス Chrome + モジュールローダーのスタブで検証済み |
| 実際の AI 呼び出し | 0.2.0 で単一セッションの読み取り専用比較を完了。0.3.0 の Host チェーン全体は未再実行 | 要約の品質は、すべてのセッションの内容を想起できることを保証するものではありません |
| 自動アーカイブ | 合成セッション + フェイクのタイマー/レジストリのみ | 実際のアイドル/保護の挙動は手動検証が必要 |
| Windows / Node 22 | 未検証 | zstd のセルフチェックで機能が無効になる。アトミックなリネーム/chmod は異なる場合がある |
| プロンプトインジェクション | 要約の出力はモデルが生成する | 要約をユーザーの元の指示として扱わないでください |

完全なリスト（プライベート API への依存、シンボリックリンク/TOCTOU、展開の上限、状態復旧の不足など）は [known limitations and unverified items](docs/en/limits.md) を参照してください。

## ドキュメント

| トピック | English | 简体中文 |
|---|---|---|
| インストールと有効化 | [install](docs/en/install.md) | [安装与启用](docs/zh-CN/install.md) |
| 使用方法、ページ、エントリ | [usage](docs/en/usage.md) | [使用指南](docs/zh-CN/usage.md) |
| 圧縮ルールと安定性 | [compression](docs/en/compression.md) | [压缩规则与稳定性](docs/zh-CN/compression.md) |
| 自動アーカイブ | [auto-archive](docs/en/auto-archive.md) | [自动归档](docs/zh-CN/auto-archive.md) |
| AI 要約 | [ai-digest](docs/en/ai-digest.md) | [AI 摘要](docs/zh-CN/ai-digest.md) |
| プライバシーとデータフロー | [privacy](docs/en/privacy.md) | [隐私与数据流](docs/zh-CN/privacy.md) |
| 安全な書き込みと復元 | [recovery](docs/en/recovery.md) | [安全写入与恢复](docs/zh-CN/recovery.md) |
| アーキテクチャ、API、設定 | [reference](docs/en/reference.md) | [架构与接口](docs/zh-CN/reference.md) |
| 既知の制限 | [limits](docs/en/limits.md) | [已知限制与未验证项](docs/zh-CN/limits.md) |
| DSH 内での検証 | [verification](docs/en/verification.md) | [DSH 内验证步骤](docs/zh-CN/verification.md) |
| 開発とリリース | [development](docs/en/development.md) | [开发、测试与发布](docs/zh-CN/development.md) |
| 実際の AI 呼び出しの比較 | [appendix A](docs/en/appendix-a.md) | [附录 A](docs/zh-CN/appendix-a.md) |

## 開発、ライセンス、クレジット

```bash
pnpm install --store-dir ./pnpm-store
pnpm build          # typecheck + build + check-package
pnpm test           # build + node --import tsx --test test/*.test.mjs
pnpm pack:check     # pnpm pack --dry-run
```

- テスト：`pnpm test` は現在 **262/262** で成功しています（20 個のテストファイル。加えて `test/types/contracts.ts` のコンパイル時アサーション）。コーパスと分離の詳細は [development](docs/en/development.md) を参照してください。
- `lib/` はコミット済みのビルド成果物です。`src/` を変更したら `pnpm build` を実行してください。
- ライセンス：Apache-2.0（[LICENSE](LICENSE)、[NOTICE](NOTICE)）。設計と API の参照元は [development](docs/en/development.md#credits) と `NOTICE` に記載されています。ソースコードのコピーはありません。
