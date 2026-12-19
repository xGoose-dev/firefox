import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { Builder, By } from "selenium-webdriver";
import firefox from "selenium-webdriver/firefox.js";

const requests = [];
const visits = [];
let heldReply;
const server = createServer(async (request, response) => {
  if (request.url === "/v1/chat/completions") {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    const tool = body.messages.at(-1)?.role !== "tool";
    if (heldReply && !tool) await heldReply.promise;
    const delta = tool ? {
      tool_calls: [{ index: 0, id: `read-scheduled-${requests.length}`, type: "function", function: { name: "read_page", arguments: '{"format":"text","selector":"#evidence"}' } }],
    } : { content: "Scheduled Firefox result." };
    const frame = (delta, finishReason = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(frame(delta) + frame({}, tool ? "tool_calls" : "stop") + "data: [DONE]\n\n");
    return;
  }
  if (request.url.startsWith("/article")) visits.push(request.url);
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end('<title>Firefox scheduled site</title><p id="evidence">SCHEDULED_FIREFOX_EVIDENCE</p>');
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
function nextMinute(minimumLeadMs) {
  const due = new Date(Math.ceil((Date.now() + minimumLeadMs) / 60_000) * 60_000);
  return { at: +due, cron: `${due.getUTCMinutes()} ${due.getUTCHours()} * * *` };
}

const temporary = await mkdtemp(resolve(tmpdir(), "xgoose-scheduled-firefox-"));
const addon = resolve(temporary, "xgoose.zip");
const profile = resolve(temporary, "profile");
let driver;
try {
  execFileSync("zip", ["-qr", addon, "."], { cwd: resolve("apps/firefox/dist") });
  await mkdir(profile);
  const reserve = createServer();
  await new Promise(resolve => reserve.listen(0, "127.0.0.1", resolve));
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const launch = async () => {
    const options = new firefox.Options().addArguments("-headless", "-profile", profile);
    if (process.env.FIREFOX_BINARY) options.setBinary(process.env.FIREFOX_BINARY);
    options.setPreference("marionette.port", port);
    // An unsigned temporary add-on has to be reinstalled after restarting Firefox.
    options.setPreference("extensions.webextensions.keepStorageOnUninstall", true);
    options.setPreference("extensions.webextensions.keepUuidOnUninstall", true);
    const service = new firefox.ServiceBuilder(process.env.GECKODRIVER)
      .addArguments("--allow-system-access", "--marionette-port", String(port));
    driver = await new Builder().forBrowser("firefox").setFirefoxOptions(options).setFirefoxService(service).build();
    await driver.manage().setTimeouts({ script: 15_000, pageLoad: 20_000 });
    await driver.manage().window().setRect({ width: 1440, height: 900 });
    await driver.installAddon(addon, true);
  };
  await launch();

  const origin = await driver.wait(async () => {
    for (const handle of await driver.getAllWindowHandles()) {
      await driver.switchTo().window(handle);
      const url = await driver.getCurrentUrl();
      const extension = url.match(/^moz-extension:\/\/[^/]+/);
      if (extension) return extension[0];
    }
  }, 15_000);
  await driver.get(origin + "/options.html#section-scheduled-tasks");
  const flag = await driver.findElement(By.id("scheduledTasksEnabled"));
  await driver.wait(() => flag.isEnabled(), 10_000);
  assert.equal(await flag.isSelected(), false);
  const send = (kind, payload) => driver.executeAsyncScript(
    "const done = arguments[arguments.length - 1]; browser.runtime.sendMessage({kind: arguments[0], payload: arguments[1]}).then(done, e => done({__error: e.message}));",
    kind, payload,
  );
  await driver.executeAsyncScript(`
    const done = arguments[arguments.length - 1];
    browser.storage.local.set({"xgoose.settings": {
      provider: "openai-compat", model: "gpt-6-luna", language: "en", analyticsEnabled: false, launcherVisibility: "always",
      apiKeys: { "openai-compat": "fixture" }, baseUrls: { "openai-compat": arguments[0] + "/v1" },
    }}).then(() => done(true));
  `, base);
  const optionsHandle = await driver.getWindowHandle();
  await driver.switchTo().newWindow("tab");
  await driver.get(base + "/article");
  const articleHandle = await driver.getWindowHandle();
  await driver.switchTo().window(optionsHandle);
  const messageArticle = (kind, url) => driver.executeAsyncScript(`
    const done = arguments[arguments.length - 1];
    const [kind, url] = arguments;
    browser.tabs.query({}).then(tabs => {
      const tab = tabs.find(tab => tab.url === url);
      return tab && browser.tabs.sendMessage(tab.id, { kind, payload: { url } });
    }).then(value => done({ ok: true, value }), error => done({ ok: false, error: error.message }));
  `, kind, url);
  const articleUrl = base + "/article";
  await driver.wait(async () => (await messageArticle("cs:scheduled_ping", articleUrl)).value?.conversationId === null,
    15_000, "Firefox scheduled chat did not become ready");
  assert.equal((await messageArticle("cs:toggle_panel", articleUrl)).ok, true);
  await driver.switchTo().window(articleHandle);
  await driver.wait(async () => driver.executeScript(
    "return !!document.querySelector('#xgoose-root')?.shadowRoot?.querySelector('.panel.open')",
  ), 10_000, "Firefox did not open the chat panel");
  const chat = await driver.findElement(By.id("xgoose-root")).getShadowRoot();
  await (await chat.findElement(By.css(".in-text"))).sendKeys("Read this page before setting a schedule.");
  await (await chat.findElement(By.css(".btn-send"))).click();
  await driver.wait(() => driver.executeScript(
    "return document.querySelector('#xgoose-root').shadowRoot.querySelector('.msg-ai')?.textContent.includes('Scheduled Firefox result.')",
  ), 20_000, "Firefox did not finish the initial chat");
  await driver.switchTo().window(optionsHandle);
  const getChats = () => send("sw:session", { op: "list" });
  const [initialChat] = await getChats();
  assert.ok(initialChat?.id);
  assert.equal(requests.length, 2);
  assert.ok(!requests[0].tools.some(tool => tool.function.name === "list_scheduled_tasks"));
  const list = () => send("sw:scheduled_list", null);
  const hasGroups = () => driver.executeAsyncScript(`
    const done = arguments[0];
    browser.permissions.contains({ permissions: ["tabGroups"] }).then(done);
  `);
  assert.equal(await hasGroups(), false);
  assert.match((await send("sw:scheduled_save", {})).__error, /Enable scheduled tasks/);
  // The first run must still work when grouping is unavailable.
  await driver.executeScript(`
    const request = browser.permissions.request;
    browser.permissions.request = async () => { browser.permissions.request = request; return false; };
  `);
  await flag.click();
  await driver.wait(async () => (await list()).enabled, 5_000);
  assert.equal(await hasGroups(), false);

  // Simulate Android in the options page and save a conditional task through its form.
  await driver.executeScript(`
    const platform = browser.runtime.getPlatformInfo;
    browser.runtime.getPlatformInfo = async () => { browser.runtime.getPlatformInfo = platform; return { os: "android" }; };
    document.querySelector("#addScheduledTask").click();
  `);
  await driver.wait(() => driver.executeScript("return !document.querySelector('#scheduledTaskForm').hidden"), 5_000);
  const mobile = await driver.executeScript(`
    const form = document.querySelector("#scheduledTaskForm");
    const controls = form.elements;
    controls.taskType.value = "javascript";
    controls.taskType.dispatchEvent(new Event("change"));
    controls.taskTitle.value = "Android fixture";
    controls.url.value = arguments[0];
    controls.expression.value = "return true;";
    controls.prompt.value = "Check this page";
    controls.cron.value = "0 9 * * *";
    controls.enabled.checked = false;
    const ntfy = document.querySelector("#scheduledTaskNtfyEnabled");
    const state = [ntfy.disabled, ntfy.closest("label").hidden, ntfy.checked, controls.action.value, controls.notifyOnCompletion.checked];
    form.requestSubmit();
    return state;
  `, articleUrl);
  assert.deepEqual(mobile, [true, true, false, "agent", true]);
  const android = await driver.wait(async () => (await list()).tasks.find(task => task.title === "Android fixture"), 5_000);
  assert.equal(android.trigger.action, "agent");
  assert.deepEqual(android.ntfyChannels, []);
  assert.equal(android.notifyOnCompletion, true);
  assert.equal((await send("sw:scheduled_delete", { id: android.id })).deleted, true);

  const live = nextMinute(4_000);
  const fields = {
    title: "Firefox fixture", url: base + "/article",
    prompt: "Read today's scheduled Firefox evidence.", cron: live.cron, timezone: "UTC", missedRunPolicy: "skip", keepTabOpen: true,
  };
  const task = await send("sw:scheduled_save", fields);
  assert.ok(task.id, JSON.stringify(task));
  assert.equal(task.nextRunAt, live.at);
  const debug = () => driver.executeAsyncScript(`
    const done = arguments[arguments.length - 1];
    Promise.all([browser.storage.local.get("xgoose.scheduledTasks"), browser.storage.session.get("xgoose.scheduledRunTab"), browser.alarms.getAll(), browser.tabs.query({})])
      .then(([state, binding, alarms, tabs]) => done({ now: Date.now(), state, binding, alarms, tabs: tabs.map(t => ({id:t.id, url:t.url, status:t.status})) }));
  `);
  // Read local storage from the settings tab. Polling the event page directly
  // would keep it awake while Firefox waits for the alarm.
  const waitForRun = (id, previousId) => driver.wait(async () => {
    const run = await driver.executeAsyncScript(`
      const [id, done] = arguments;
      const key = "xgoose.scheduledTasks";
      browser.storage.local.get(key).then(data => done(data[key]?.tasks.find(task => task.id === id)?.lastRun));
    `, id);
    return run && run.id !== previousId && run.alert !== "pending" && run;
  }, 30_000, `Firefox scheduled run did not finish for ${id}`, 400).catch(async error => {
    console.error("Scheduled Firefox state:", await debug());
    throw error;
  });
  console.log(`Firefox is waiting for the live alarm at ${new Date(live.at).toISOString()}.`);
  await setTimeout(live.at - Date.now());
  const completed = await waitForRun(task.id);
  assert.deepEqual(completed.result, { status: "completed", text: "Scheduled Firefox result." });
  assert.equal(completed.alert, "unavailable", "Result remains visible without notification permission");
  assert.equal(requests.length, 4);
  assert.deepEqual(visits, ["/article"]);
  const chats = await getChats();
  assert.deepEqual(chats.map(chat => chat.id), [initialChat.id]);
  assert.match(JSON.stringify(chats[0].messages), /Read today's scheduled Firefox evidence/);
  assert.match(JSON.stringify(requests[3].messages), /SCHEDULED_FIREFOX_EVIDENCE/);
  for (const name of ["read_page", "skill_call", "list_tabs", "wait_agents", "list_scheduled_tasks"]) {
    assert.ok(requests[2].tools.some(tool => tool.function.name === name), `Scheduled Firefox Agent offers ${name}`);
  }
  assert.ok(!requests[2].tools.some(tool => tool.function.name === "js_exec"), "User Scripts is optional in Firefox");
  await driver.wait(() => driver.executeScript(
    "return document.querySelector('#scheduledTasksList summary')?.textContent.includes('Completed')",
  ), 10_000, "The options page did not show the completed run");
  assert.ok((await driver.getAllWindowHandles()).includes(articleHandle));
  const { audit, tasks: [ran] } = await list();
  assert.ok(audit.some(event => event.action === "finished" && event.method === "chat"));

  // Re-enable from a real user gesture. Firefox can now grant tabGroups.
  await flag.click();
  await driver.wait(async () => !(await list()).enabled && await flag.isEnabled(), 5_000);
  await flag.click();
  await driver.wait(async () => (await list()).enabled && await hasGroups(), 5_000);
  const taskGroups = () => driver.executeAsyncScript(`
    const [done] = arguments;
    Promise.all([browser.tabGroups.query({ title: "xgoose" }), browser.tabs.query({})]).then(([groups, tabs]) =>
      done(groups.map(group => tabs.filter(tab => tab.groupId === group.id).map(tab => tab.url).sort())));
  `);
  await driver.wait(async () => (await taskGroups()).flat().includes(articleUrl), 10_000);

  const setTrigger = async trigger => {
    const saved = await send("sw:scheduled_save", { id: task.id, patch: { trigger } });
    assert.equal(saved.id, task.id, JSON.stringify(saved));
  };
  let previous = completed;
  const runNow = async () => {
    assert.equal(await send("sw:scheduled_run_now", { id: task.id }), null);
    previous = await waitForRun(task.id, previous.id);
    return previous.result;
  };

  // Read-only expressions work without the optional User Scripts permission.
  await setTrigger({ selector: "#evidence", expression: 'snapshot.text.includes("NEW_EVIDENCE")', action: "agent" });
  assert.equal((await runNow()).condition, "waiting");
  assert.equal(requests.length, 4);
  await driver.switchTo().window(articleHandle);
  await driver.executeScript("document.querySelector('#evidence').textContent = 'NEW_EVIDENCE'");
  await driver.switchTo().window(optionsHandle);
  const matched = await runNow();
  assert.equal(matched.condition, "matched");
  assert.equal(matched.status, "completed");
  assert.match(JSON.stringify(requests.at(-1).messages), /NEW_EVIDENCE/);
  assert.equal((await runNow()).condition, "unchanged");
  assert.equal(requests.length, 6, "Only the first match should call the model");
  await setTrigger({ code: "return true;", action: "agent" });
  const denied = await runNow();
  assert.equal(denied.status, "failed");
  assert.match(denied.text, /user.?scripts/i);
  assert.equal(requests.length, 6, "A denied script must not invoke the agent");

  // Hold the last model reply and advance only this run's deadline. A late
  // success cannot overwrite the timeout, even if the alarm has not fired yet.
  await setTrigger(null);
  heldReply = Promise.withResolvers();
  assert.equal(await send("sw:scheduled_run_now", { id: task.id }), null);
  await driver.wait(() => requests.length === 8, 15_000, "Scheduled agent did not reach the fixture");
  assert.match((await send("sw:scheduled_run_now", { id: task.id })).__error, /already running/);
  const expired = await driver.executeAsyncScript(`
    const [id, done] = arguments;
    const key = "xgoose.scheduledTasks";
    browser.storage.local.get(key).then(async data => {
      const run = data[key].runs.find(run => run.taskId === id);
      run.deadline = Date.now() - 1;
      await browser.storage.local.set(data);
      return run.id;
    }).then(done, error => done({ __error: error.message }));
  `, task.id);
  heldReply.resolve();
  heldReply = undefined;
  const timedOut = await waitForRun(task.id, previous.id);
  assert.equal(timedOut.id, expired);
  assert.equal(timedOut.result.status, "failed");
  assert.match(timedOut.result.text, /timed out/);
  assert.equal((await list()).tasks[0].nextRunAt, ran.nextRunAt, "Manual runs preserve the next alarm");
  assert.deepEqual(visits, ["/article"]);
  assert.deepEqual(await send("sw:scheduled_delete", { id: task.id }), { id: task.id, deleted: true, title: task.title });
  await driver.switchTo().window(articleHandle);
  await driver.close();
  await driver.switchTo().window(optionsHandle);
  const beforeRestart = requests.length;
  const { at: offlineDue, cron: offlineCron } = nextMinute(10_000);
  const offline = { ...fields, cron: offlineCron, keepTabOpen: false };
  const missed = await send("sw:scheduled_save", { ...offline, title: "Skip while closed", url: base + "/article/skip" });
  assert.equal(missed.nextRunAt, offlineDue);
  const catchUp = [];
  for (const suffix of ["first", "second"]) {
    const task = await send("sw:scheduled_save", {
      ...offline, title: `Catch up ${suffix}`, url: base + "/article/" + suffix, missedRunPolicy: "run_on_reopen",
    });
    assert.equal(task.nextRunAt, offlineDue);
    catchUp.push(task.id);
  }
  await driver.quit();
  driver = undefined;
  assert.ok(Date.now() < offlineDue, "Firefox must close before the cron time");
  console.log(`Firefox closed. Waiting for the cron time ${new Date(offlineDue).toISOString()}.`);
  await setTimeout(offlineDue - Date.now() + 600);
  assert.deepEqual(visits, ["/article"]);

  // Block both final replies until each task has read its page. This also
  // proves that unrelated overdue tasks can make progress concurrently.
  heldReply = Promise.withResolvers();
  await launch();
  await driver.get(origin + "/options.html#section-scheduled-tasks");
  await driver.wait(() => requests.length >= beforeRestart + 4, 30_000, "Firefox did not catch up both tasks").catch(async error => {
    console.error("Scheduled Firefox state after restart:", await debug());
    throw error;
  });
  assert.deepEqual((await list()).runningTaskIds.toSorted(), catchUp.toSorted());
  assert.deepEqual(await taskGroups(), [[base + "/article/first", base + "/article/second"]]);
  heldReply.resolve();
  heldReply = undefined;
  for (const id of catchUp) {
    const run = await waitForRun(id);
    assert.equal(run.result.status, "completed", JSON.stringify(run.result));
  }
  const after = await list();
  assert.equal(after.tasks.find(task => task.id === missed.id).lastRun ?? null, null);
  assert.ok(after.tasks.every(task => task.nextRunAt > offlineDue));
  assert.deepEqual(visits.toSorted(), ["/article", "/article/first", "/article/second"]);
  assert.equal(requests.length, beforeRestart + 4);
  assert.equal(requests.slice(beforeRestart).filter(body => body.messages.at(-1).role === "tool" &&
    JSON.stringify(body.messages.at(-1)).includes("SCHEDULED_FIREFOX_EVIDENCE")).length, 2);
  assert.equal(await send("sw:scheduled_flag", { enabled: false }), null);
  await driver.wait(async () => !(await driver.findElement(By.id("scheduledTaskControls")).isDisplayed()), 5_000);
  console.log("Firefox passed live alarms, chat reuse, conditional runs, script permission denial, timeouts, grouped parallel tabs, and both restart policies.");
} finally {
  heldReply?.resolve();
  await driver?.quit();
  await rm(temporary, { recursive: true, force: true });
  server.close();
}
