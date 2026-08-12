#!/usr/bin/env node
/**
 * Interactive GramJS login → writes data/user.session
 */
import { getUserClient, disconnectUserClient } from "../lib/userClient.js";
import { config } from "../lib/config.js";

const client = await getUserClient({ interactive: true });
const me = await client.getMe();
console.log("Logged in as:", me.username || me.firstName, `(id ${me.id})`);
console.log("Session saved to:", config.sessionPath);
console.log(
  "For Vercel, set STRING_SESSION to the contents of that file (or reuse from telegram-monthly-top).",
);
await disconnectUserClient(client);
