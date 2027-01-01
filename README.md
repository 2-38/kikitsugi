# Kikitsugi

録音を保存し、文字起こしを検索できるローカルアプリです。会話に出た用事や提案を候補にして、元の発言を聞きながら引き受けるかどうかを決めたり、完了した用事を記録したりできます。

## 合成デモを試す

Linux では Node.js 22.23.4 と、PATH にある `ffmpeg`、`ffprobe` を使います。初回の依存パッケージの取得にはインターネット接続が必要です。デモはアカウントや API キーなしで動きます。

```sh
npm ci --ignore-scripts
npm run build
npm run follow-up -- demo
```

デモは合成音声と用意した文字起こしを取り込みます。同じ文字起こしを読み直しても候補は増えず、訂正や完了が反映されます。文字起こしの更新で新しい用事が加わる様子も確認できます。デモは文字起こしを生成せず、終了時に録音とデータベースを削除します。

To try the synthetic demo, run the commands above. Start the recording library with `npm start` and sign in at `http://127.0.0.1:8787` using the token in `~/.config/kikitsugi/config.json`.

## 自分の録音と文字起こしを取り込む

別のツールで用意した文字起こしがあれば、音声と一緒に JSON の取り込みリストで指定できます。次の例を `manifest.json` に保存し、音声ファイル名と発言を自分のものに置き換えてください。ファイル名は取り込みリストを置いたフォルダーからの相対パスか、絶対パスで書きます。文字起こしだけを使う場合は `audio_path` を省きます。

```json
{
  "items": [
    {
      "external_id": "demo-01",
      "title": "打ち合わせ",
      "audio_path": "./meeting.wav",
      "existing_transcript": [
        {"start_ms": 0, "end_ms": 1200, "speaker": "A", "text": "棚の寸法を確認してもらえますか？"},
        {"start_ms": 1300, "end_ms": 2600, "speaker": "B", "text": "私が明日、棚の寸法を確認します。"}
      ]
    }
  ]
}
```

`external_id` は取り込む録音ごとに変えてください。Plaud 形式の取り込み機能を使いますが、Plaud のアカウントは不要です。マニフェストには読み込ませるファイルだけを指定してください。署名付き URL など外部の音声を取得する場合だけ、CLI に `--allow-remote-audio` を付けます。

```sh
node dist/cli/main.js import-plaud --manifest manifest.json --mode index_existing --no-embed
npm start
```

同じ端末で `http://127.0.0.1:8787` を開きます。初回起動で生成される `~/.config/kikitsugi/config.json` の `apiToken` でログインしてください。アプリは端末内からの接続を想定しています。インターネットには直接公開しないでください。

ブラウザー録音とファイルの取り込みは、Kikitsugi を動かしている端末に保存します。Gemini のキーを設定していても、保存だけでは Google に送りません。文字起こしを生成する場合は、録音の詳細で Google を使う処理を選んでください。候補の抽出には文字起こしが必要です。

## 候補を抽出して確認する

別のターミナルで次のコマンドを実行してください。読み取り元はアプリが使っている録音データベースです。候補と確認結果は別のデータベースに保存します。

```sh
npm run follow-up -- scan ./follow-up.sqlite ~/.local/share/kikitsugi/kikitsugi.sqlite
npm run follow-up -- list ./follow-up.sqlite
```

結果の `evidence` に発言全文、話者の識別子、録音 ID、開始・終了時刻（ミリ秒）が入ります。ログイン後、`http://127.0.0.1:8787` に続けて `recordingLink` をブラウザーで開くと、録音の該当位置に戻れます。音声のない文字起こしでも発言を確認できます。

`CANDIDATE_ID` を結果の `id` に置き換えて、必要な操作を選んでください。

```sh
npm run follow-up -- edit ./follow-up.sqlite CANDIDATE_ID '棚の内寸を測る'
npm run follow-up -- accept ./follow-up.sqlite CANDIDATE_ID
npm run follow-up -- done ./follow-up.sqlite CANDIDATE_ID
npm run follow-up -- dismiss ./follow-up.sqlite CANDIDATE_ID
npm run follow-up -- reopen ./follow-up.sqlite CANDIDATE_ID
```

- 「私が確認します」のような引き受けと、「確認してもらえますか」「確認しましょう」のような依頼や提案を、日本語の文の形で拾います。`約束：内容` や `用事：内容` の書式も使えます。
- `proposal` は話者からの提案です。内容と話者を確認し、自分で引き受ける場合は `accept` を実行してから `done` に進めます。`commitment` も、誰の用事かを確認してから完了にしてください。候補名は `edit`、取り消しは `dismiss` です。完了や取り消しを戻すときは `reopen` を使います。
- 同じ録音で同じ話者が同じ言い方を繰り返した場合は、最初の発言を表示します。再走査しても訂正、取り消し、完了は保持されます。対象の発言が消えると候補は非アクティブになり、元の記録は一覧に残ります。
- 話者が利用者本人かどうか、文脈上の約束、後日別の録音で言い直した内容、期限は自動判断しません。同じ用事でも言い回しや録音が異なれば別候補になります。走査は手動です。発言からコマンドを実行したり、外部に送信したりする機能はありません。

## 外部連携と保存場所

### Gemini

`KIKITSUGI_GEMINI_API_KEY` をプロセスの環境変数で設定するか、同じ変数を書いたファイルを `KIKITSUGI_ENV_FILE` で指定すると有効になります。既定では `.env` を探さず、汎用の `GEMINI_API_KEY` でも有効になりません。キーを指定しない状態でも、録音の保存、既存の文字起こしの取り込み、全文検索、候補の確認を利用できます。

| 操作 | Google に送るもの |
| --- | --- |
| 録音の詳細で文字起こしを実行 | 処理用の音声、元のファイル名または録音タイトル、設定した辞書のヒント。文字起こし後は、検索用の文章も送ります。 |
| 録音の詳細で音声区間を送信 | 選んだ区間の音声。 |
| ハイブリッド検索・意味検索を選択して検索 | 検索語。検索欄の既定は端末内のキーワード検索です。 |
| ブラウザー録音の保存、ファイル取り込み、受信フォルダーの監視、キーワード検索 | Google への送信なし。 |

CLI と HTTP API も音声の取り込みと検索は既定でローカルです。クラウド処理のモード、または取り込み済みテキストの埋め込みを明示的に指定した場合は、Google に送信する処理が始まるか、処理待ちに追加されます。ワーカーの起動中は、すでに投入したジョブが進みます。

Google での文字起こし、埋め込み、ハイブリッド検索・意味検索には、モデルと契約に応じて料金がかかります。画面の月額は、このアプリが当月（UTC）に記録した文字起こし、文章・音声の埋め込み、検索語の埋め込みを集計した推定額です。処理待ち・実行中で未記録の分、他のアプリからの利用は集計に入りません。Google の請求書や残高とは別の数字です。設定した予算は一括アップグレードの見積もり判定に使います。個別の文字起こしや検索を含む全 API 呼び出しに適用される停止上限ではありません。

音声入力とバッチ処理の既定モデルは `gemini-4-neon`、検索用の埋め込みは `gemini-embedding-2` です。導入の検証では本番 API を呼び出していません。利用できるモデルや料金、保持条件はサービスで確認してください。 [Gemini Neon](https://ai.google.dev/gemini-api/docs/models/gemini-4-neon) · [Embeddings](https://ai.google.dev/gemini-api/docs/embeddings) · [料金](https://ai.google.dev/gemini-api/docs/pricing) · [利用条件](https://ai.google.dev/gemini-api/terms)

### MCP

`npm run mcp:dist` は、既存の録音データベースを読み取り専用で開くローカル stdio サーバーです。接続したクライアントは録音の一覧、文字起こし、要約、保存済みの分析結果、取り込み状況と利用量を参照できます。MCP から音声ファイルの読み出し、取り込み、候補の書き換え、Gemini への問い合わせはできません。MCP クライアントが取得したデータをどこに送るかは、クライアント側の設定と契約を確認してください。

### ローカルデータ

- `~/.local/share/kikitsugi/` に音声、作業ファイル、受信フォルダー、`kikitsugi.sqlite` ができます。受信フォルダーの自動監視は既定で無効です。
- `~/.config/kikitsugi/` に設定が入ります。アプリの辞書は既定ではこのフォルダーの `glossary.json` を参照します。データや設定の場所は `KIKITSUGI_DATA_DIR`、`KIKITSUGI_CONFIG_FILE` で変更できます。
- 候補データベースはコマンドで指定した場所にできます。非アクティブな候補、訂正、状態、根拠の発言も残ります。録音データベースごとに別のファイルを指定してください。
- ローカルデータを消す場合は、アプリと MCP を終了し、データ、設定、候補データベースと必要に応じてバックアップを削除します。アプリから録音を削除しても、取り込み元と外部サービスのデータは各保存先に残ります。

Silero VAD はオプションの音声区間検出です。既定の音声区間検出では外部 API を使いません。

開発時は `npm test` と `npm run build` を実行してください。

[MIT ライセンス](LICENSE) · [第三者ソフトウェアの表示](THIRD_PARTY.md)
