import * as vscode from "vscode";
import * as https from "https";
import * as http from "http";
import * as fs from "fs";
import * as path from "path";

let statusBarItem: vscode.StatusBarItem;

function getConfig() {
  const cfg = vscode.workspace.getConfiguration("openhost-tab-complete");
  return {
    endpoint: cfg.get<string>("endpoint", ""),
    apiKeyFile: cfg.get<string>("apiKeyFile", ""),
    apiKey: cfg.get<string>("apiKey", ""),
    debounceMs: cfg.get<number>("debounceMs", 500),
    maxTokens: cfg.get<number>("maxTokens", 128),
    contextLines: cfg.get<number>("contextLines", 100),
    enabled: cfg.get<boolean>("enabled", true),
    timeoutMs: cfg.get<number>("timeoutMs", 10000),
  };
}

function resolveApiKey(cfg: ReturnType<typeof getConfig>): string {
  if (cfg.apiKeyFile) {
    const resolved = cfg.apiKeyFile.replace(/^~/, process.env.HOME || "");
    try {
      return fs.readFileSync(resolved, "utf-8").trim();
    } catch {
      return "";
    }
  }
  return cfg.apiKey;
}

interface InfillResponse {
  content: string;
}

function requestInfill(
  endpoint: string,
  apiKey: string,
  prefix: string,
  suffix: string,
  maxTokens: number,
  timeoutMs: number,
  signal: AbortSignal
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }

    const url = new URL(endpoint.replace(/\/+$/, "") + "/infill");
    const isHttps = url.protocol === "https:";
    const lib = isHttps ? https : http;

    const body = JSON.stringify({
      input_prefix: prefix,
      input_suffix: suffix,
      n_predict: maxTokens,
      stream: false,
      cache_prompt: true,
      t_max_predict_ms: Math.max(timeoutMs - 1000, 2000),
    });

    const req = lib.request(
      {
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: url.pathname,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let data = "";
        res.on("data", (chunk: Buffer) => (data += chunk.toString()));
        res.on("end", () => {
          if (res.statusCode !== 200) {
            reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
            return;
          }
          try {
            const parsed: InfillResponse = JSON.parse(data);
            resolve(parsed.content || "");
          } catch {
            reject(new Error("Invalid JSON response"));
          }
        });
      }
    );

    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("timeout"));
    });

    const onAbort = () => {
      req.destroy();
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });

    req.write(body);
    req.end();
  });
}

class TabCompleteProvider implements vscode.InlineCompletionItemProvider {
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAbort: AbortController | null = null;

  async provideInlineCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    _context: vscode.InlineCompletionContext,
    token: vscode.CancellationToken
  ): Promise<vscode.InlineCompletionItem[] | undefined> {
    const cfg = getConfig();
    if (!cfg.enabled || !cfg.endpoint) {
      return undefined;
    }

    // Cancel previous in-flight request
    if (this.lastAbort) {
      this.lastAbort.abort();
    }

    // Debounce
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }

    return new Promise((resolve) => {
      this.debounceTimer = setTimeout(async () => {
        const abort = new AbortController();
        this.lastAbort = abort;

        token.onCancellationRequested(() => abort.abort());

        try {
          const apiKey = resolveApiKey(cfg);

          // Build prefix/suffix from document context
          const prefixStart = Math.max(0, position.line - cfg.contextLines);
          const prefixRange = new vscode.Range(
            new vscode.Position(prefixStart, 0),
            position
          );
          const prefix = document.getText(prefixRange);

          const suffixEnd = Math.min(
            document.lineCount - 1,
            position.line + cfg.contextLines
          );
          const suffixRange = new vscode.Range(
            position,
            new vscode.Position(suffixEnd, document.lineAt(suffixEnd).text.length)
          );
          const suffix = document.getText(suffixRange);

          statusBarItem.text = "$(loading~spin) Tab Complete";

          const content = await requestInfill(
            cfg.endpoint,
            apiKey,
            prefix,
            suffix,
            cfg.maxTokens,
            cfg.timeoutMs,
            abort.signal
          );

          statusBarItem.text = "$(check) Tab Complete";

          if (!content || abort.signal.aborted) {
            resolve(undefined);
            return;
          }

          const item = new vscode.InlineCompletionItem(
            content,
            new vscode.Range(position, position)
          );
          resolve([item]);
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          if (msg !== "aborted" && msg !== "timeout") {
            statusBarItem.text = "$(error) Tab Complete";
            console.error("[openhost-tab-complete]", msg);
          } else {
            statusBarItem.text = "$(dash) Tab Complete";
          }
          resolve(undefined);
        }
      }, cfg.debounceMs);
    });
  }
}

export function activate(context: vscode.ExtensionContext) {
  statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100
  );
  statusBarItem.text = "$(dash) Tab Complete";
  statusBarItem.command = "openhost-tab-complete.toggle";
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  const provider = new TabCompleteProvider();
  const disposable = vscode.languages.registerInlineCompletionItemProvider(
    { pattern: "**" },
    provider
  );
  context.subscriptions.push(disposable);

  const toggleCmd = vscode.commands.registerCommand(
    "openhost-tab-complete.toggle",
    () => {
      const cfg = vscode.workspace.getConfiguration("openhost-tab-complete");
      const current = cfg.get<boolean>("enabled", true);
      cfg.update("enabled", !current, vscode.ConfigurationTarget.Global);
      vscode.window.showInformationMessage(
        `Tab Complete: ${!current ? "enabled" : "disabled"}`
      );
      statusBarItem.text = !current
        ? "$(check) Tab Complete"
        : "$(circle-slash) Tab Complete";
    }
  );
  context.subscriptions.push(toggleCmd);
}

export function deactivate() {}
