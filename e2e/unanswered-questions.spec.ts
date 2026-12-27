// Files run two at a time against one server. These tests publish metrics, which marks saved briefs as changed,
// so this file is named to run away from presentation-journey.spec.ts.
import { expect, test, type Page } from "@playwright/test";

const as = async (page: Page, person: string) => {
  await page.locator(".who select").selectOption({ label: person });
  await page.getByRole("button", { name: "Home", exact: true }).click();
};
const ask = (page: Page, question: string) => page.getByLabel("Ask a question or describe a dashboard").fill(question);

test("an ambiguous question is asked once, and the next person sees who settled it", async ({ page }) => {
  await page.goto("/");
  await as(page, "Ada (global admin)");
  await ask(page, "how is revenue retention trending");
  const choices = page.getByRole("group", { name: "Which metric do you mean?" });
  await expect(choices).toContainText("Gross revenue retention");
  await choices.getByRole("button", { name: /^Net revenue retention/ }).click();
  await expect(page.locator(".question-check")).toContainText("Using Net revenue retention");
  await as(page, "Bo (EMEA manager)");
  await ask(page, "revenue retention by plan");
  await expect(page.locator(".question-check")).toContainText("Ada (global admin) asked something like this");
  await expect(page.getByRole("button", { name: "Use Gross revenue retention" })).toBeVisible();
});

test("an undefined question is drafted, charted as unapproved, settled, and its askers are told", async ({ page }) => {
  await page.goto("/");
  await as(page, "Bo (EMEA manager)");
  await ask(page, "refunds last month");
  await expect(page.locator(".question-check")).toContainText("There’s no agreed metric for this yet.");
  await expect(page.locator(".question-check")).toContainText("isn’t the same thing");
  await page.getByRole("button", { name: "Define it now" }).click();
  const form = page.getByRole("form", { name: "Propose a metric" });
  await form.getByLabel("Label", { exact: true }).fill("Refunded MRR");
  await form.getByRole("combobox").selectOption("fct_mrr_movements");
  await form.getByLabel("Expression", { exact: true }).fill("SUM(fct_mrr_movements.mrr_delta_usd)");
  await form.getByLabel(/Always-on filter/).fill("fct_mrr_movements.movement_type = 'contraction'");
  await form.getByRole("button", { name: "Check and propose" }).click();
  await expect(page.locator(".question-row")).toContainText("Draft: Refunded MRR");
  await as(page, "Cy (Americas manager)");
  await ask(page, "refunds by plan");
  await expect(page.locator(".question-check")).toContainText("Not approved yet");
  await page.locator(".composer-build-btn").click();
  await expect(page.locator("main")).toContainText("Refunded MRR");
  await expect(page.locator(".tile-unapproved")).toHaveText(["Not approved yet", "Not approved yet: Refunded MRR", "Not approved yet: Refunded MRR"]);
  await page.goto("/");
  await as(page, "Ada (global admin)");
  await page.getByRole("button", { name: "Open questions" }).click();
  await expect(page.locator(".question-row")).toContainText("Asked by 2 people");
  await page.getByLabel(/^Use an existing metric for/).selectOption({ label: "Lost MRR (USD)" });
  await expect(page.getByRole("status")).toContainText("2 people will be told");
  // Switching person is enough: no reload.
  await as(page, "Cy (Americas manager)");
  const notice = page.getByRole("region", { name: "Answers to your questions" });
  await expect(notice).toContainText("You saw Refunded MRR. The approved metric is Lost MRR (USD)");
  await notice.getByRole("button", { name: "Got it" }).click();
  await expect(notice).toHaveCount(0);
});

const suggested = (page: Page) => page.waitForRequest((r) => r.url().endsWith("/api/suggest")).then((r) => r.postDataJSON());

test("pressing Enter straight away waits for the answer instead of guessing", async ({ page }) => {
  await page.goto("/");
  await ask(page, "new signups by country by week");
  const sent = suggested(page);
  await page.getByLabel("Ask a question or describe a dashboard").press("Enter");
  expect((await sent).metrics[0]).toBe("new_signups");
});

test("building an ambiguous question points at the choices first", async ({ page }) => {
  await page.goto("/");
  await as(page, "Ada (global admin)");
  await ask(page, "customer growth");
  await page.locator(".composer-build-btn").click();
  await expect(page.locator(".question-check .optcard").first()).toBeFocused();
  await expect(page.locator(".question-check")).toContainText("If you build a dashboard now it will show");
  const sent = suggested(page);
  await page.locator(".composer-build-btn").click();
  await sent;
});

test("an answer belongs to the person who got it", async ({ page }) => {
  await page.goto("/");
  await as(page, "Ada (global admin)");
  await ask(page, "customer value");
  await page.locator(".question-check .optcard").first().click();
  await expect(page.locator(".question-check")).toContainText("You picked this");
  await page.locator(".who select").selectOption({ label: "Bo (EMEA manager)" });
  await expect(page.locator(".composer-form .question-check")).toContainText("Ada (global admin) asked something like this");
});

test("a failed lookup says so and builds nothing", async ({ page }) => {
  await page.goto("/");
  await page.route("**/api/questions/resolve", (route) => route.fulfill({ status: 503, json: { error: "Lookup is down" } }));
  let built = false; page.on("request", (r) => { if (r.url().endsWith("/api/suggest")) built = true; });
  await ask(page, "MRR by plan");
  await page.locator(".composer-build-btn").click();
  await expect(page.locator(".composer-form [role=alert]")).toContainText("Lookup is down");
  expect(built).toBe(false);
});

test("a request for metrics on different tables says what it leaves out", async ({ page }) => {
  await page.goto("/");
  await ask(page, "ending mrr and arpu");
  await expect(page.locator(".question-check")).toContainText("Using Ending MRR (USD) and ARPU (USD)");
  await expect(page.locator(".question-check")).toContainText("this dashboard will leave it out");
});

// Other specs read the shared catalogue, so the draft does not outlive this file.
test.afterAll(async ({ request }) => { await request.delete("/api/sources/duckglue-local/metrics/refunded_mrr"); });
