// Fork-only copy of the pre-sync onboarding e2e (kept by the upstream sync of
// 2026-12-24). Upstream rewrote conference-room-typing-intro.spec.ts around the
// chat launch flow, so this flow (including the fork's adapter-mismatch warning
// check, CTO ruling on #133) no longer matches the merged UI. It is kept as
// fixme until the owner decides whether to port it to the new onboarding flow.
import { test, expect, type Page } from "@playwright/test";
import {
  assertOnlyChatExists,
  choiceReplies,
  expectWelcomeCardAboveComposer,
  installLaunchIntercepts,
  runOnboardingWizard,
  typedFixtureReply,
  welcomeFixtureText,
} from "./conference-room-onboarding.shared";

async function questionCardLayout(page: Page) {
  return page.getByTestId("task-chat-composer-takeover").evaluate(panel => {
    const style = getComputedStyle(panel);
    const header = panel.querySelector('[data-testid="task-chat-composer-takeover-header"]')!;
    const options = panel.querySelectorAll('[role="radio"], input[type="radio"]');
    const rect = panel.getBoundingClientRect();
    const composer = panel.parentElement!.querySelector(".paperclip-task-chat-composer")!.getBoundingClientRect();
    return {
      border: style.border, radius: style.borderRadius, padding: style.padding, shadow: style.boxShadow,
      headerMargin: getComputedStyle(header).marginBottom,
      optionSpacing: options[1].getBoundingClientRect().top - options[0].getBoundingClientRect().top,
      width: rect.width, left: rect.left, gapAboveComposer: composer.top - rect.bottom,
    };
  });
}

/** Drive the wizard from the /onboarding route through to "Get started". */
async function runOnboardingWizard(page: Page, companyName: string) {
  await page.goto("/onboarding");

  // Launcher card path (existing companies) — enter the wizard if the
  // route shows a launcher instead of opening the wizard directly.
  const startBtn = page.getByRole("button", { name: /Start Onboarding/i });
  if (await startBtn.count()) await startBtn.first().click();

  // Step 0: front door (skipped when the wizard opens on the create path).
  const frontDoor = page.getByText("Build a new organization");
  if (await frontDoor.count()) await frontDoor.first().click();

  // Step 1: company name.
  await page.getByPlaceholder("e.g. Northwind Labs").fill(companyName);
  await page.getByRole("button", { name: /^Continue/ }).click();

  // Step 1's "Next" creates the company; the mission step no longer runs.

  // Step 3: name the agent. The role picker is gone — the arc asks for a
  // name and hires under the neutral `general` role.
  await page.waitForSelector("#onboarding-agent-name", { timeout: 30_000 });
  await page.locator("#onboarding-agent-name").fill("Ada");
  await page.getByRole("button", { name: /^Next/ }).click();

  // Step 4: adapter (claude_local default); heartbeat is intercepted.
  await page.getByRole("button", { name: /^Connect$/ }).click();

  // Step 5: review → Get started creates the first task and opens its
  // detail page.
  const getStarted = page.getByRole("button", { name: /Get started/ });
  await getStarted.waitFor({ timeout: 20_000 });
  // The hire is rerouted to an http adapter, so Review must warn about the
  // requested-vs-hired adapter mismatch (CTO ruling on #133).
  await expect(page.getByTestId("onboarding-adapter-mismatch-warning")).toContainText(
    "Connected with",
    { timeout: 20_000 },
  );
  await expect(page.getByTestId("onboarding-adapter-mismatch-warning")).toContainText("(http)");
  await getStarted.click();
}

async function assertFirstTaskExists(page: Page, companyName: string) {
  const companiesRes = await page.request.get("/api/companies");
  expect(companiesRes.ok()).toBe(true);
  const companies = await companiesRes.json();
  const company = companies.find(
    (candidate: { name: string }) => candidate.name === companyName,
  );
  expect(company).toBeTruthy();

  const issuesRes = await page.request.get(`/api/companies/${company.id}/issues`);
  expect(issuesRes.ok()).toBe(true);
  const issues = await issuesRes.json();
  const firstTask = issues.find(
    (candidate: { title: string }) => candidate.title === FIRST_TASK_TITLE,
  );
  expect(firstTask).toBeTruthy();
  await expect(page.getByText(FIRST_TASK_TITLE).first()).toBeVisible({
    timeout: 15_000,
  });
}

test.describe.fixme("First-task launch after onboarding wizard (fork, pre-sync flow)", () => {
  test("creates the first task and opens its detail page", async ({ page, baseURL }) => {
    await instrumentNavLog(page);
    await installLaunchIntercepts(page, baseURL);

    const companyName = `E2E-TypingIntro-${Date.now()}`;
    await runOnboardingWizard(page, companyName);

    await expectLandsOnFirstTaskWithoutDashboardBounce(page);
    await assertFirstTaskExists(page, companyName);
  });

  // PAP-404 regression: the dashboard bounce only fires when the instance
  // already has a company for the route-sync effect to reset selection to.
  // Seed one first, then onboard a brand-new company and assert we still land
  // on the first task without a dashboard bounce.
  test("lands on the first task even when a company already exists", async ({
    page,
    baseURL,
  }) => {
    await instrumentNavLog(page);
    await installLaunchIntercepts(page, baseURL);

    // Seed a pre-existing company so the companies list is non-empty when the
    // wizard launches — the exact condition that reproduced the bounce.
    const seedRes = await page.request.post("/api/companies", {
      data: { name: `E2E-Seed-${Date.now()}` },
    });
    const name = `E2E-Welcome-${Date.now()}`;
    let chatId = "";
    let companyId = "";
    await runOnboardingWizard(page, name, undefined, async () => {
      const response = await greeted;
      expect(response.ok()).toBe(true);
      expect(await response.json()).toMatchObject({ started: true, runId: null });
      expect(new URL(page.url()).pathname).toContain("/onboarding");
      const companies = await (await page.request.get("/api/companies")).json();
      companyId = companies.find((company: { name: string }) => company.name === name).id;
      const chats = await (await page.request.get(`/api/companies/${companyId}/chats`)).json();
      chatId = chats[0].id;
      await expect.poll(async () => {
        const comments = await (await page.request.get(`/api/issues/${chatId}/comments`)).json();
        return comments.map((comment: { body: string }) => comment.body);
      }).toContain(welcomeFixtureText);
      await expect(page.getByText(welcomeFixtureText, { exact: true })).toHaveCount(0);
      await expect(page.getByTestId("task-chat-composer-takeover")).toHaveCount(0);
      await page.screenshot({ path: test.info().outputPath("first-chat-01-review.png"), fullPage: true });
      // The trace counts rAF samples inside each entrance's mid-flight window
      // (~200 ms at real speed). A CPU-starved CI renderer can paint only one
      // frame there, so slow CSS animations for the reveal. Typing runs on a
      // timer and is unaffected; the ordering and motion assertions are unchanged.
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Animation.enable");
      await cdp.send("Animation.setPlaybackRate", { playbackRate: 0.25 });
    });
    await expect(page).toHaveURL(/\/chats\/[^/]+$/);
    const choices = page.getByTestId("task-chat-composer-takeover");
    await expect(choices).toBeVisible();
    const readMotion = () => page.evaluate(() => {
      const trace = (window as typeof window & { welcomeTrace?: MotionTrace }).welcomeTrace;
      if (!trace) throw new Error("The welcome trace was not initialized");
      return trace;
    });
    await expect.poll(async () => (await readMotion()).events).toEqual([
      "onboarding-welcome-animation:animationstart", "onboarding-welcome-animation:animationend",
      "onboarding-choices-animation:animationstart", "onboarding-choices-animation:animationend",
    ]);
    const { frames, prefixes, firstChoiceText } = await readMotion();
    expect(firstChoiceText).toBe(welcomeFixtureText);
    expect(prefixes.at(-1)).toBe(welcomeFixtureText);
    expect(prefixes.length).toBeGreaterThan(4);
    for (const [index, prefix] of prefixes.entries()) {
      expect(welcomeFixtureText.startsWith(prefix)).toBe(true);
      if (index > 0) expect(prefix.length).toBeGreaterThan(prefixes[index - 1].length);
    }
    expect([...new Set(frames)]).toEqual(["chat-before-welcome", "welcome", "choices"]);
    expect(frames.filter(phase => phase === "welcome").length).toBeGreaterThan(1);
    expect(frames.filter(phase => phase === "choices").length).toBeGreaterThan(1);
    await expect(page.getByText(welcomeFixtureText, { exact: true })).toHaveCount(1);
    const labels = ["Interview me about my goals Recommended", "Tell me what Paperclip can do", "Help me accomplish a task", "Other"];
    await expect(choices.getByText(/goals interview.*signup name and email/i)).toBeVisible();
    const options = choices.getByRole("radio");
    await expect(options).toHaveCount(labels.length);
    for (const [index, label] of labels.entries()) {
      await expect(options.nth(index)).toHaveAccessibleName(label);
      await expect(options.nth(index)).toBeVisible();
    }
    await expectWelcomeCardAboveComposer(page);
    await page.screenshot({ path: test.info().outputPath("first-chat-02-welcome-and-choices.png"), fullPage: true });
    await assertOnlyChatExists(page, name);
    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.reload();
    await expect(choices).toBeVisible();
    await expect(page.getByTestId("onboarding-welcome-animation")).toHaveCount(0);
    await expect(page.locator("[data-onboarding-choices-animation]")).toHaveCount(0);
    expect((await readMotion()).events).toEqual([]);
    await expectWelcomeCardAboveComposer(page);
    const welcomeLayout = await questionCardLayout(page);
    await choices.getByRole("button", { name: /^Dismiss / }).click();
    await expect(choices).toHaveCount(0);
    await page.getByTestId("task-chat-unanswered-question").click();
    await expect(choices).toBeVisible();
    const runs = () => page.request.get(`/api/companies/${companyId}/heartbeat-runs`).then(response => response.json());
    expect(await runs()).toEqual([]);
    await choices.getByRole("radio", { name: "Interview me about my goals" }).click();
    expect(await runs()).toEqual([]);
    await choices.getByRole("button", { name: /send|submit|continue/i }).click();
    await expect(page.getByText(choiceReplies.interview, { exact: true })).toBeVisible({ timeout: 30_000 });
    expect(await runs()).toHaveLength(1);
    const transcript = page.getByTestId("task-chat-agent-bubble").or(page.getByTestId("task-chat-human-bubble"));
    const expectedOrder = [welcomeFixtureText, "Interview me about my goals", choiceReplies.interview];
    await expect(transcript).toContainText(expectedOrder);
    await page.reload();
    await expect(transcript).toContainText(expectedOrder);
    await page.screenshot({ path: test.info().outputPath("first-chat-03-answer.png"), fullPage: true });
    const cards = await (await page.request.get(`/api/issues/${chatId}/interactions`)).json();
    expect(cards.filter((card: { kind: string }) => card.kind === "ask_user_questions")).toHaveLength(1);
    expect(cards[0]).toMatchObject({ status: "answered", result: { answers: [{ optionIds: ["interview"] }] } });
    const editor = page.getByTestId("task-chat-composer-input").locator('[contenteditable="true"]');
    await editor.fill("build a website");
    await page.getByTestId("task-chat-composer-send").click();
    await expect(page.getByText(typedFixtureReply, { exact: true })).toBeVisible({ timeout: 30_000 });
    await page.reload();
    await expect(transcript).toContainText([...expectedOrder, "build a website", typedFixtureReply]);
    await expect(page.getByText("Couldn’t finish this attempt.", { exact: false })).toHaveCount(0);
    await assertOnlyChatExists(page, name);

    const ordinary = await page.request.post(`/api/issues/${chatId}/interactions`, { data: {
      kind: "ask_user_questions", title: "Pick a color", continuationPolicy: "none",
      payload: { version: 1, questions: [{ id: "color", prompt: "Which color?", selectionMode: "single",
        options: [{ id: "red", label: "Red" }, { id: "blue", label: "Blue" }] }] },
    } });
    expect(ordinary.ok(), await ordinary.text()).toBe(true);
    await page.reload();
    await expect(choices.getByRole("radio", { name: "Blue" })).toBeVisible();
    expect(await questionCardLayout(page)).toEqual({
      ...welcomeLayout,
      optionSpacing: expect.closeTo(welcomeLayout.optionSpacing, 2),
    });
  });

  for (const reducedMotion of ["reduce", "no-preference"] as const) {
    const title = reducedMotion === "reduce"
      ? "finishes setup while the welcome request is pending and respects reduced motion"
      : "types a delayed greeting after chat is already open";
    test(title, async ({ page, baseURL }) => {
      test.setTimeout(180_000);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      await page.emulateMedia({ reducedMotion });
      await installLaunchIntercepts(page, baseURL);
      await page.route("**/onboarding/greeting", async route => { await gate; await route.continue(); });
      const name = `E2E-Welcome-Delayed-${Date.now()}`;
      await runOnboardingWizard(page, name);
      await expect(page).toHaveURL(/\/chats\/[^/]+$/);
      await expect(page.getByTestId("task-chat-composer-add")).toBeVisible();
      await expect(page.getByText(welcomeFixtureText, { exact: true })).toHaveCount(0);
      await expect(page.getByTestId("task-chat-composer-takeover")).toHaveCount(0);
      release();
      if (reducedMotion === "no-preference") {
        const typing = page.getByTestId("onboarding-welcome-animation").getByTestId("task-chat-agent-bubble");
        await expect.poll(async () => {
          const text = (await typing.allTextContents())[0] ?? "";
          return text.length > 0 && text.length < welcomeFixtureText.length && welcomeFixtureText.startsWith(text);
        }).toBe(true);
        await expect(page.getByTestId("task-chat-composer-takeover")).toHaveCount(0);
      }
      await expect(page.getByText(welcomeFixtureText, { exact: true })).toBeVisible();
      await expect(page.getByTestId("task-chat-composer-takeover")).toBeVisible();
      await expect(page.getByTestId("onboarding-welcome-animation")).toHaveCount(0);
      await expect(page.locator("[data-onboarding-choices-animation]")).toHaveCount(0);
      await assertOnlyChatExists(page, name);
    });
  }
});
