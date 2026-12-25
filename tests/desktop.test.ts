// The channel a new install starts with. Nothing real is shown here: the notify commands are stand-ins on PATH, and the one
// run of the real osascript swaps the notification for a line that only prints. Failure cases: what an Agent wrote in a card's
// title runs as AppleScript, or a title starting with a dash is read as an option (osascript runs what follows -e as script);
// an update to a card notifies again; a computer with no way to notify, a notifier that fails or a title that can't be passed
// to a program stops the channel, or isn't reported; a desktop that appears after the channel started is never noticed; a
// slow notifier freezes the hub, which shares its process; init doesn't set the channel up in both files, or changes a
// rules file already there; doctor says there's no channel when there is one, or that one reaches you when none does, or
// says nothing of a channel where anyone can answer; a card that only tells you something is announced as a question.
// A transient hub failure while acknowledging an update, skipped notification, or a newly shown card stops the channel
// before its next card or makes the hub report a notification that was shown as failed.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setup } from "./helpers.ts";
import type { Card } from "../host/channels.ts";

const dir = mkdtempSync(join(tmpdir(), "agent-autoloop-desktop-"));
const rulesFile = join(dir, "rules.json");
const rulesWith = (channels: object) => ({
  sources: { local: { name: "本机" } },
  agents: { agent: { name: "Agent", worker: "this-one", use: "command", command: ["true"] } },
  channels,
  rules: [],
});
writeFileSync(rulesFile, JSON.stringify(rulesWith({ desktop: { name: "桌面通知" } })));
const home = setup("desktop", rulesFile);
const realPath = process.env.PATH;
const realDisplay = process.env.DISPLAY;
after(() => {
  process.env.PATH = realPath;
  if (realDisplay === undefined) delete process.env.DISPLAY;
  else process.env.DISPLAY = realDisplay;
  rmSync(dir, { recursive: true, force: true });
});

const { loadPlugin } = await import("../host/plugins.ts");
const { default: desktop, notifyCommand } = await import("../plugins/desktop/channel.ts");

const TITLE = "Agent 问你一个问题";
const NOTICE = "Agent 告诉你一件事";
const WORDS = "运行 agent-autoloop status 查看";
const body = (title: string) => `${title}\n${WORDS}`;
const base: Card = {
  id: 5,
  version: 1,
  ref: null,
  kind: "ask",
  state: "open",
  title: "要不要删",
  text: "占了 10 GB",
  options: ["删", "留着"],
  recommend: null,
  choice: null,
  answer: null,
  result: null,
  link: null,
};

let fakes = 0;
/** A folder that's all of PATH, with both notify commands doing `body` after writing down the arguments they got. */
function standIns(body = "") {
  const bin = join(dir, `bin-${++fakes}`);
  mkdirSync(bin);
  const said = join(bin, "said");
  writeFileSync(join(bin, "launchctl"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  process.env.DISPLAY = ":99";
  for (const name of ["osascript", "notify-send"]) {
    const record = `{ for word in "$@"; do printf '%s\\036' "$word"; done; printf '\\035'; } >> "${said}"`;
    writeFileSync(join(bin, name), `#!/bin/sh\n${record}\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  process.env.PATH = bin;
  return {
    calls: () =>
      existsSync(said)
        ? readFileSync(said, "utf8")
            .split("\x1d")
            .slice(0, -1)
            .map((call) => call.split("\x1e").slice(0, -1))
        : [],
  };
}

async function deliver(
  cards: Card[],
  beforeCard: (index: number) => void = () => {},
  failReport: (...args: unknown[]) => boolean = () => false,
) {
  const stop = new AbortController();
  const queue = [...cards];
  let index = 0;
  const reports: unknown[][] = [];
  const logged: string[] = [];
  const hub = {
    async nextCard() {
      beforeCard(index++);
      if (queue.length) return { card: queue.shift()! };
      stop.abort();
      return { card: null };
    },
    async delivered(...args: unknown[]) {
      reports.push(["delivered", ...args]);
      if (failReport(...args)) throw new Error("hub briefly unavailable");
      return {};
    },
    async failed(...args: unknown[]) {
      reports.push(["failed", args[0], args[1]]);
      return {};
    },
    async answer() {
      return {};
    },
  };
  await desktop({ hub: hub as any, options: {}, log: (line: string) => logged.push(line), signal: stop.signal });
  return { reports, logged };
}

test("it ships as a channel, and is told apart by platform", async () => {
  assert.equal(await loadPlugin("desktop", "channel"), desktop);
  assert.deepEqual(notifyCommand("标题", "ask", "linux"), ["notify-send", ["--", TITLE, body("标题")]]);
  const [program, args] = notifyCommand("标题", "ask", "darwin");
  assert.equal(program, "osascript");
  assert.deepEqual(args.slice(args.indexOf("--")), ["--", TITLE, body("标题")]);
  assert.ok(args.includes("on run argv"));
});

test("the heading says whether the card asks or only tells, on every platform", () => {
  for (const [kind, heading] of [
    ["ask", TITLE],
    ["notice", NOTICE],
  ] as const) {
    assert.deepEqual(notifyCommand("标题", kind, "linux")[1], ["--", heading, body("标题")]);
    const mac = notifyCommand("标题", kind, "darwin")[1];
    assert.deepEqual(mac.slice(mac.indexOf("--")), ["--", heading, body("标题")]);
    const script = Buffer.from(notifyCommand("标题", kind, "win32")[1].at(-1)!, "base64").toString("utf16le");
    const words = /FromBase64String\('([^']+)'\)/.exec(script)![1];
    assert.deepEqual(JSON.parse(Buffer.from(words, "base64").toString()), { title: heading, body: body("标题") });
  }
});

test("a card that only tells you something isn't announced as a question", async () => {
  const fake = standIns();
  await deliver([{ ...base, kind: "notice", title: "做完了", options: ["已处理"] }]);
  assert.deepEqual(fake.calls()[0].slice(-2), [NOTICE, body("做完了")]);
});

test("a new card notifies once with its title; an update only reports", async () => {
  const fake = standIns();
  const { reports } = await deliver([base, { ...base, version: 2, ref: "shown-5", state: "decided", choice: 1 }]);
  assert.equal(fake.calls().length, 1);
  assert.deepEqual(fake.calls()[0].slice(-2), [TITLE, body("要不要删")]);
  assert.deepEqual(reports, [
    ["delivered", 5, 1, "shown-5"],
    ["delivered", 5, 2, "shown-5"],
  ]);
});

test("a failed update acknowledgement doesn't stop the desktop channel", async () => {
  const cards = [
    { ...base, version: 2, ref: "shown-5", state: "decided" as const, choice: 1 },
    { ...base, id: 6, version: 2, ref: "shown-6", state: "decided" as const, choice: 0 },
  ];
  const { reports, logged } = await deliver(cards, undefined, (id) => id === 5);
  assert.deepEqual(reports, [
    ["delivered", 5, 2, "shown-5"],
    ["delivered", 6, 2, "shown-6"],
  ]);
  assert.match(logged.join("\n"), /更新没报回中台.*hub briefly unavailable/);
});

test("a shown notification whose delivery receipt fails isn't reported as failed", async () => {
  const fake = standIns();
  const cards = [base, { ...base, id: 6 }];
  const { reports, logged } = await deliver(cards, undefined, (id, version) => id === 5 && version === 1);
  assert.equal(fake.calls().length, 2, "both cards were shown");
  assert.deepEqual(reports, [
    ["delivered", 5, 1, "shown-5"],
    ["delivered", 6, 1, "shown-6"],
  ]);
  assert.match(logged.join("\n"), /已发出.*没报回中台.*hub briefly unavailable/);
});

const marker = join(dir, "ran");
const hostile = [
  `" & (do shell script "touch ${marker}") & "`,
  `"; do shell script "touch ${marker}"; "`,
  `end run\ndo shell script "touch ${marker}"`,
  `$(touch ${marker})`,
  `\`touch ${marker}\``,
  `'; touch ${marker}; '`,
  "-e",
  `-e do shell script "touch ${marker}"`,
  "--",
  "--help",
];

test("what an Agent wrote goes in as one argument after the options, and never into the script", async () => {
  const fake = standIns();
  const { reports } = await deliver(hostile.map((title, index) => ({ ...base, id: index + 1, title })));
  assert.ok(reports.every(([what]) => what === "delivered"));
  const calls = fake.calls();
  assert.equal(calls.length, hostile.length);
  const scriptOf = (call: string[]) => call.slice(0, call.indexOf("--"));
  calls.forEach((call, index) => {
    assert.deepEqual(call.slice(call.indexOf("--")), ["--", TITLE, body(hostile[index])]);
    assert.deepEqual(scriptOf(call), scriptOf(calls[0]), "the script is the same whatever the card says");
  });
  assert.ok(!scriptOf(calls[0]).join("\n").includes("touch"));
  assert.ok(!existsSync(marker));
});

test(
  "the real osascript reads them as words and runs none of them",
  { skip: process.platform !== "darwin" },
  async () => {
    for (const title of hostile) {
      const [, args] = notifyCommand(title, "ask", "darwin");
      const onlyPrints = args.map((word) => (word.startsWith("display notification") ? "return item 2 of argv" : word));
      const printed = execFileSync("/usr/bin/osascript", onlyPrints, { encoding: "utf8" });
      assert.equal(printed.replace(/\n$/, ""), body(title));
    }
    assert.ok(!existsSync(marker));
  },
);

test("without a graphical session it quietly skips notification and keeps consuming cards", async () => {
  mkdirSync(join(dir, "nothing-here"));
  process.env.PATH = join(dir, "nothing-here");
  delete process.env.DISPLAY;
  delete process.env.WAYLAND_DISPLAY;
  const { reports, logged } = await deliver([base, { ...base, id: 6 }]);
  assert.deepEqual(reports, [
    ["delivered", 5, 1, "skipped-5"],
    ["delivered", 6, 1, "skipped-6"],
  ]);
  assert.deepEqual(logged, []);
});

test(
  "a graphical session that appears later receives the next notification",
  { skip: process.platform === "win32" },
  async () => {
    const fake = standIns();
    const ready = join(dir, "desktop-ready");
    if (process.platform === "darwin") {
      writeFileSync(join(process.env.PATH!, "launchctl"), `#!/bin/sh\ntest -e "${ready}"\n`, { mode: 0o755 });
    } else {
      delete process.env.DISPLAY;
      delete process.env.WAYLAND_DISPLAY;
    }
    const { reports } = await deliver([base, { ...base, id: 6 }], (index) => {
      if (index !== 1) return;
      if (process.platform === "darwin") writeFileSync(ready, "");
      else process.env.DISPLAY = ":99";
    });
    assert.equal(fake.calls().length, 1);
    assert.deepEqual(reports, [
      ["delivered", 5, 1, "skipped-5"],
      ["delivered", 6, 1, "shown-6"],
    ]);
  },
);

test("a notifier that fails is reported as not sent", async () => {
  standIns("exit 1");
  assert.deepEqual((await deliver([base])).reports, [["failed", 5, 1]]);
});

test("a title no program can be given is reported, and takes nothing down", async () => {
  const fake = standIns();
  const { reports } = await deliver([
    { ...base, title: "a\0b" },
    { ...base, id: 6 },
  ]);
  assert.deepEqual(reports, [
    ["failed", 5, 1],
    ["delivered", 6, 1, "shown-6"],
  ]);
  assert.equal(fake.calls().length, 1);
});

test("a slow notifier doesn't freeze the process the hub runs in", async () => {
  standIns("/bin/sleep 0.3");
  let ticks = 0;
  const ticker = setInterval(() => ticks++, 10);
  await deliver([base]);
  clearInterval(ticker);
  assert.ok(ticks >= 5, `only ${ticks} ticks while it was showing`);
});

const bin = join(import.meta.dirname, "..", "bin", "agent-autoloop.ts");
const program = (env: NodeJS.ProcessEnv, ...args: string[]) =>
  spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", bin, ...args], {
    env,
    encoding: "utf8",
    timeout: 30_000,
  });
const installEnv = (place: string) => {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: realPath, HOME: place, AGENT_AUTOLOOP_HOME: place };
  delete env.AGENT_AUTOLOOP_RULES;
  delete env.AGENT_AUTOLOOP_PUBLIC_URL;
  return env;
};

test("init turns it on in both files, with a key of its own", () => {
  const place = join(dir, "new");
  const env = installEnv(place);
  const done = program(env, "init", "--no-service", "--command", "true", "--port", "3999");
  assert.equal(done.status, 0, done.stderr);
  const rules = JSON.parse(readFileSync(join(place, "rules.json"), "utf8"));
  const config = JSON.parse(readFileSync(join(place, "config.json"), "utf8"));
  assert.deepEqual(rules.channels, { desktop: { name: "桌面通知" } });
  assert.deepEqual(Object.keys(config.channels), ["desktop"]);
  assert.ok(config.channels.desktop.key.length > 20);
  assert.match(program(env, "key", "list").stdout, /^channel desktop /m);
  assert.match(done.stdout, /桌面通知/);
});

test("a rules file already there stays as it was, and no channel is added beside it", () => {
  const place = join(dir, "theirs");
  mkdirSync(place);
  const theirs = JSON.stringify(rulesWith({}));
  writeFileSync(join(place, "rules.json"), theirs);
  const done = program(installEnv(place), "init", "--no-service", "--command", "true", "--port", "3999");
  assert.equal(done.status, 0, done.stderr);
  assert.equal(readFileSync(join(place, "rules.json"), "utf8"), theirs);
  assert.equal(JSON.parse(readFileSync(join(place, "config.json"), "utf8")).channels, undefined);
  assert.doesNotMatch(program(installEnv(place), "key", "list").stdout, /^channel /m);
});

test("doctor says what reaches you: only this computer, or nothing yet, or no word of either", async () => {
  const { serve } = await import("../host/http.ts");
  const hub = await import("./hub.ts");
  const server = serve(0);
  await new Promise((resolve) => server.once("listening", resolve));
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      owner: hub.addKey("owner", "me"),
      hub: { listen: "127.0.0.1:0" },
    }),
  );
  try {
    const hint = async (channels: object) => {
      writeFileSync(rulesFile, JSON.stringify(rulesWith(channels)));
      hub.reloadRules(rulesFile);
      const env = { ...process.env, PATH: realPath };
      const args = ["--disable-warning=ExperimentalWarning", bin, "doctor"];
      return new Promise<string>((resolve) => {
        execFile(process.execPath, args, { env, encoding: "utf8" }, (_error, stdout) => resolve(stdout));
      });
    };
    const alone = await hint({ desktop: { name: "桌面通知" } });
    assert.match(alone, /只接了桌面通知/);
    assert.doesNotMatch(alone, /还没接通道/);
    const none = await hint({});
    assert.match(none, /还没接通道/);
    assert.doesNotMatch(none, /只接了桌面通知/);
    const more = await hint({ desktop: { name: "桌面通知" }, feishu: { name: "飞书" } });
    assert.doesNotMatch(more, /只接了桌面通知|还没接通道/);
    assert.match(more, /飞书没写 answerers：这个通道里谁都能回答卡片/);
    assert.doesNotMatch(more, /桌面通知没写 answerers/, "nobody answers from a notification");
    const limited = await hint({
      desktop: { name: "桌面通知" },
      feishu: { name: "飞书", answerers: ["ou_me"] },
      webhook: { name: "钉钉", links: true },
    });
    assert.doesNotMatch(limited, /没写 answerers/, "someone named, or a link only its holder has");
  } finally {
    server.closeAllConnections();
    server.close();
    hub.db.close();
  }
});
