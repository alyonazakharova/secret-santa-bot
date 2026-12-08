import { Bot, GrammyError, HttpError } from "grammy";
import { Cipher } from "./crypto.js";
import { groupHandlers } from "./group.js";
import { privateHandlers } from "./private.js";
import { Repo } from "./repo.js";
import { EncryptedStore } from "./store.js";

function env(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing env var ${name}. See .env.example`);
    process.exit(1);
  }
  return v;
}

const store = new EncryptedStore(process.env.DB_PATH ?? "./data/santa.db", new Cipher(env("SECRET_KEY")));
const repo = new Repo(store);
const bot = new Bot(env("BOT_TOKEN"));

bot.use(groupHandlers(repo));
bot.use(privateHandlers(repo));

bot.catch((err) => {
  // Never log update contents: they contain names and wishlist items.
  const e = err.error;
  if (e instanceof GrammyError) console.error("Telegram API error:", e.description);
  else if (e instanceof HttpError) console.error("Network error:", e.message);
  else console.error("Handler error:", e instanceof Error ? e.message : e);
});

await bot.api.setMyCommands(
  [
    { command: "santa", description: "Start / show the Secret Santa in this group" },
    { command: "cancelsanta", description: "Cancel it and delete its data" },
    { command: "help", description: "How it works" },
  ],
  { scope: { type: "all_group_chats" } },
);
await bot.api.setMyCommands(
  [
    { command: "menu", description: "My Secret Santa games" },
    { command: "add", description: "Add an item to my wishlist" },
    { command: "help", description: "How it works" },
  ],
  { scope: { type: "all_private_chats" } },
);

const stop = async () => {
  await bot.stop();
  store.close();
  process.exit(0);
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

await bot.start({
  // chat_member updates let us learn about members joining/leaving (bot must be admin).
  allowed_updates: ["message", "callback_query", "chat_member", "my_chat_member"],
  onStart: (me) => console.log(`@${me.username} is running`),
});
