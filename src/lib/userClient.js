/**
 * GramJS user client — same pattern as telegram-monthly-top.
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { TelegramClient, Logger } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { assertUserApi, config } from "./config.js";

// Quiet GramJS noise so index progress stays readable
try {
  Logger.setLevel?.("none");
} catch {
  /* older gramjs */
}

function loadSessionString() {
  if (config.stringSession) return config.stringSession.trim();
  const sessionPath = config.sessionPath;
  if (fs.existsSync(sessionPath)) {
    return fs.readFileSync(sessionPath, "utf8").trim();
  }
  return "";
}

function persistSession(client) {
  if (config.isVercel) return;
  try {
    const sessionPath = config.sessionPath;
    fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
    fs.writeFileSync(sessionPath, client.session.save(), "utf8");
  } catch (err) {
    console.warn("Could not persist session file:", err.message);
  }
}

/**
 * @param {{ interactive?: boolean }} [opts]
 */
export async function getUserClient(opts = {}) {
  const { interactive = true } = opts;
  const { apiId, apiHash } = assertUserApi();
  const sessionStr = loadSessionString();

  if (!sessionStr && !interactive) {
    throw new Error(
      "No user session. Run `npm run login`, or set STRING_SESSION / SESSION_PATH.",
    );
  }

  const client = new TelegramClient(new StringSession(sessionStr), apiId, apiHash, {
    connectionRetries: 8,
    useWSS: true,
    // Long index runs need reconnect after DC blips / file-ref refresh
    autoReconnect: true,
    requestRetries: 5,
    downloadRetries: 5,
  });

  if (sessionStr) {
    await client.connect();
    if (!(await client.checkAuthorization())) {
      if (!interactive) {
        throw new Error("Session invalid. Re-run: npm run login");
      }
      await interactiveLogin(client);
    }
  } else {
    await interactiveLogin(client);
  }

  persistSession(client);
  return client;
}

async function interactiveLogin(client) {
  if (!process.stdin.isTTY) {
    throw new Error("Interactive login requires a TTY. Use STRING_SESSION.");
  }
  const rl = readline.createInterface({ input, output });
  try {
    await client.start({
      phoneNumber: async () =>
        (await rl.question("Phone (+…): ")).trim(),
      password: async () =>
        (await rl.question("2FA password (if any): ")).trim(),
      phoneCode: async () =>
        (await rl.question("Code from Telegram: ")).trim(),
      onError: (err) => console.error(err),
    });
  } finally {
    rl.close();
  }
}

export async function disconnectUserClient(client) {
  try {
    await client.disconnect();
  } catch {
    /* ignore */
  }
  try {
    await client.destroy();
  } catch {
    /* ignore */
  }
}
