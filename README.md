# mcp-connector

Claude Desktop から **リモート (Streamable HTTP) の MCP サーバ**へ、
`Authorization: Bearer` ヘッダーを注入して接続するための薄い stdio ブリッジです。

Claude Desktop はローカルプロセスの **stdio** トランスポートにしか直接接続できません。
本ツールを `command` として起動することで、stdio ⇄ HTTP を中継し、
リモートの `/mcp`（例: Rails + [`mcp`](https://github.com/modelcontextprotocol/ruby-sdk) gem）に接続できます。

```
Claude Desktop ──stdio──▶ mcp-connector ──HTTP(+Bearer)──▶ https://host/mcp
```

MCP 公式 TypeScript SDK の `StdioServerTransport` と `StreamableHTTPClientTransport` を
相互結線し、JSON-RPC メッセージを解釈せず素通しします。
そのためリモート側のツール追加・変更にコード改修なしで追従します。

## 必要環境

- Node.js 18 以上

## セットアップ

```bash
cd /Users/muraoka/work/mcp-connector
npm install
npm run build      # dist/index.js を生成
```

## 使い方

```bash
mcp-connector <MCP_SERVER_URL> [--token-env <ENV_NAME>]
```

| 引数 / オプション | 説明 |
| --- | --- |
| `<MCP_SERVER_URL>` | 接続先の MCP エンドポイント (例: `https://host/mcp`)。省略時は環境変数 `MCP_SERVER_URL` を参照 |
| `--token-env <NAME>` | Bearer トークンを格納した環境変数名 (既定: `MCP_BEARER_TOKEN`) |

トークンは**環境変数**から読み取ります（コマンドライン引数には載せません）。

### 手動起動の例

```bash
MCP_BEARER_TOKEN=<FaciloAccount.key> node dist/index.js http://localhost:3000/mcp
```

ログはすべて **stderr** に出力されます（stdout は MCP プロトコル通信専用）。

## Claude Desktop への登録

設定ファイル: `~/Library/Application Support/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "facilo-buyer-agent": {
      "command": "node",
      "args": [
        "/Users/muraoka/work/mcp-connector/dist/index.js",
        "https://<host>/mcp"
      ],
      "env": {
        "MCP_BEARER_TOKEN": "<FaciloAccount.key>"
      }
    }
  }
}
```

設定後、Claude Desktop を再起動するとツール一覧に表示されます。

> ローカルの Rails に繋ぐ場合は URL を `http://localhost:3000/mcp` に置き換えてください。

## 動作確認 (MCP Inspector)

[MCP Inspector](https://github.com/modelcontextprotocol/inspector) でブリッジ単体の疎通を確認できます。

```bash
MCP_BEARER_TOKEN=<key> npx @modelcontextprotocol/inspector \
  node /Users/muraoka/work/mcp-connector/dist/index.js http://localhost:3000/mcp
```

Inspector 上で `initialize` 完了 → `tools/list` → 各ツール実行が確認できれば成功です。
