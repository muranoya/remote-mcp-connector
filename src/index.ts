#!/usr/bin/env node
/**
 * mcp-connector
 *
 * Claude Desktop（stdio トランスポートのみ対応）から、リモートの
 * Streamable HTTP な MCP サーバ（例: Rails + mcp gem の /mcp）へ
 * Authorization: Bearer ヘッダーを注入して接続するための薄いブリッジ。
 *
 * 仕組み:
 *   Claude Desktop --stdio--> [StdioServerTransport] <=結線=> [StreamableHTTPClientTransport(+Bearer)] --HTTP--> /mcp
 *
 * 2 つの Transport の onmessage/send を相互結線し、JSON-RPC メッセージを
 * 解釈せず素通しする。これによりリモート側のツール追加・変更に追従不要。
 *
 * 重要: stdout は stdio トランスポートのプロトコル通信専用。
 *       ログは必ず stderr (console.error) に出すこと。console.log は厳禁。
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

const DEFAULT_TOKEN_ENV = "MCP_BEARER_TOKEN";

interface Config {
  serverUrl: string;
  token: string;
  tokenEnv: string;
}

function logError(message: string, err?: unknown): void {
  if (err !== undefined) {
    console.error(`[mcp-connector] ${message}: ${errorMessage(err)}`);
  } else {
    console.error(`[mcp-connector] ${message}`);
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function usage(): string {
  return [
    "使い方: mcp-connector <MCP_SERVER_URL> [--token-env <ENV_NAME>]",
    "",
    "  <MCP_SERVER_URL>     接続先の Streamable HTTP MCP エンドポイント (例: https://host/mcp)",
    "                       省略時は環境変数 MCP_SERVER_URL を参照",
    `  --token-env <NAME>   Bearer トークンを格納した環境変数名 (既定: ${DEFAULT_TOKEN_ENV})`,
    "",
    "環境変数:",
    "  MCP_SERVER_URL       接続先URL (引数未指定時)",
    `  ${DEFAULT_TOKEN_ENV}      Bearer トークン (--token-env で変更可)`,
  ].join("\n");
}

function parseConfig(argv: string[]): Config {
  const args = argv.slice(2);
  let serverUrl: string | undefined;
  let tokenEnv = DEFAULT_TOKEN_ENV;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--token-env") {
      const value = args[++i];
      if (!value) {
        logError("--token-env には環境変数名を指定してください");
        console.error(usage());
        process.exit(1);
      }
      tokenEnv = value;
    } else if (arg === "-h" || arg === "--help") {
      console.error(usage());
      process.exit(0);
    } else if (arg.startsWith("-")) {
      logError(`不明なオプション: ${arg}`);
      console.error(usage());
      process.exit(1);
    } else if (serverUrl === undefined) {
      serverUrl = arg;
    } else {
      logError(`余分な引数: ${arg}`);
      console.error(usage());
      process.exit(1);
    }
  }

  serverUrl ??= process.env.MCP_SERVER_URL;

  if (!serverUrl) {
    logError("接続先URLが指定されていません");
    console.error(usage());
    process.exit(1);
  }

  // URL 妥当性チェック
  try {
    // eslint-disable-next-line no-new
    new URL(serverUrl);
  } catch {
    logError(`接続先URLが不正です: ${serverUrl}`);
    process.exit(1);
  }

  const token = process.env[tokenEnv];
  if (!token) {
    logError(`Bearer トークンが環境変数 ${tokenEnv} に設定されていません`);
    console.error(usage());
    process.exit(1);
  }

  return { serverUrl, token, tokenEnv };
}

async function main(): Promise<void> {
  const config = parseConfig(process.argv);

  const httpTransport = new StreamableHTTPClientTransport(new URL(config.serverUrl), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${config.token}`,
      },
    },
  });
  const stdioTransport = new StdioServerTransport();

  let closing = false;
  const shutdown = (code: number): void => {
    if (closing) return;
    closing = true;
    void Promise.allSettled([httpTransport.close(), stdioTransport.close()]).then(() => {
      process.exit(code);
    });
  };

  // Claude Desktop (stdio) -> リモート (HTTP)
  stdioTransport.onmessage = (message: JSONRPCMessage) => {
    void httpTransport.send(message).catch((err) => {
      logError("リモートMCPへの転送に失敗しました", err);
      // リクエスト (id あり) なら、クライアントへエラー応答を返してハングを防ぐ
      const id = (message as { id?: unknown }).id;
      if (id !== undefined && id !== null) {
        void stdioTransport
          .send({
            jsonrpc: "2.0",
            id: id as string | number,
            error: {
              code: -32000,
              message: `mcp-connector: リモートMCPへの転送に失敗しました: ${errorMessage(err)}`,
            },
          })
          .catch(() => {
            /* 応答送信失敗は無視 */
          });
      }
    });
  };

  // リモート (HTTP) -> Claude Desktop (stdio)
  httpTransport.onmessage = (message: JSONRPCMessage) => {
    syncProtocolVersion(httpTransport, message);
    void stdioTransport.send(message).catch((err) => {
      logError("クライアントへの転送に失敗しました", err);
    });
  };

  httpTransport.onerror = (err) => logError("リモートMCPトランスポートでエラー", err);
  stdioTransport.onerror = (err) => logError("stdio トランスポートでエラー", err);
  httpTransport.onclose = () => {
    logError("リモートMCP接続がクローズされました");
    shutdown(0);
  };
  stdioTransport.onclose = () => {
    logError("stdio 接続がクローズされました");
    shutdown(0);
  };

  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));

  try {
    await httpTransport.start();
  } catch (err) {
    logError("リモートMCPトランスポートの開始に失敗しました", err);
    process.exit(1);
  }
  await stdioTransport.start();

  logError(`起動しました: ${config.serverUrl} (token: $${config.tokenEnv})`);
}

/**
 * initialize 応答に含まれる protocolVersion を HTTP トランスポートへ反映する。
 * これにより以降のリクエストに MCP-Protocol-Version ヘッダーが正しく付与される。
 * (生のトランスポートプロキシでは Client クラスによる setProtocolVersion 呼び出しが
 *  行われないため、ここで補完する)
 */
function syncProtocolVersion(transport: StreamableHTTPClientTransport, message: JSONRPCMessage): void {
  if ("result" in message && message.result && typeof message.result === "object") {
    const pv = (message.result as { protocolVersion?: unknown }).protocolVersion;
    if (typeof pv === "string") {
      transport.setProtocolVersion?.(pv);
    }
  }
}

main().catch((err) => {
  logError("致命的なエラーで終了します", err);
  process.exit(1);
});
