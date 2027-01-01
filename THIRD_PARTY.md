# 第三者ソフトウェアの表示

Kikitsugi のソース配布物には依存パッケージ、Node.js、FFmpeg、AI モデルを同梱しません。npm が取得するパッケージのバージョン、公開レジストリの URL、整合性ハッシュは [package-lock.json](package-lock.json) で確認できます。インストールした依存パッケージを再配布する場合は、そのバージョンに適用される著作権表示、ライセンス本文、NOTICE、ソース提供などの条件を別途満たしてください。

| 直接依存 | ライセンスと一次情報 |
| --- | --- |
| Google Gen AI SDK | Apache-2.0。[@google/genai 3.12.0](https://registry.npmjs.org/@google/genai/3.12.0) |
| Hono と Node.js アダプター | MIT。[hono 5.0.7](https://registry.npmjs.org/hono/5.0.7)、[@hono/node-server 2.2.0](https://registry.npmjs.org/@hono/node-server/2.2.0) |
| MCP TypeScript SDK | MIT。[@modelcontextprotocol/sdk 1.32.3](https://registry.npmjs.org/@modelcontextprotocol/sdk/1.32.3) |
| avr-vad | MIT。Copyright (c) 2025 Agent Voice Response。[avr-vad 1.0.10](https://registry.npmjs.org/avr-vad/1.0.10) |
| Zod | MIT。[zod 4.6.6](https://registry.npmjs.org/zod/4.6.6) |
| TypeScript と Node.js 型定義 | Apache-2.0 と MIT。[typescript 5.9.3](https://registry.npmjs.org/typescript/5.9.3)、[@types/node 22.20.8](https://registry.npmjs.org/@types/node/22.20.8) |

- Silero VAD のモデルファイルは `avr-vad` の配布物から参照します。上流は MIT で、Silero Team の著作権表示と許諾文の保持が必要です。`KIKITSUGI_VAD_MODEL_PATH` で別のモデルを指定する場合は、そのモデルの入手元と条件を確認してください。 [Silero VAD のライセンス](https://github.com/snakers4/silero-vad/blob/master/LICENSE)
- ONNX Runtime は `avr-vad` の依存物です。上流ソースの MIT と、バイナリに同梱される第三者の通知を確認してから再配布してください。 [ONNX Runtime のライセンス](https://github.com/microsoft/onnxruntime/blob/main/LICENSE) · [第三者の通知](https://github.com/microsoft/onnxruntime/blob/main/ThirdPartyNotices.txt)
- Node.js と SQLite は利用者の環境のものを使います。SQLite は上流の告知ではパブリックドメインです。Node.js の配布には個別の同梱物の条件も適用されます。 [Node.js のライセンス](https://github.com/nodejs/node/blob/v22.23.4/LICENSE) · [SQLite の著作権](https://sqlite.org/copyright.html)
- FFmpeg と FFprobe は外部コマンドとして実行します。FFmpeg の配布条件は構成次第で LGPL や GPL などが適用されるため、利用する配布元の表示を参照してください。 [FFmpeg のライセンスと配布条件](https://ffmpeg.org/legal.html)
- Gemini は利用者が設定する外部 API です。Google のモデルや重みの再配布許諾はこのプロジェクトのライセンスに含まれません。 [Gemini API 利用条件](https://ai.google.dev/gemini-api/terms)

サンプルの辞書、文字起こし、用事とテスト用の音声生成手順は、このリポジトリ向けの合成素材です。録音ファイルは実行時に生成します。
