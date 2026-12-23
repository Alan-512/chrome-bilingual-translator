import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { chromium, expect, test } from "@playwright/test";

test.setTimeout(60_000);

const projectRoot = process.cwd();
const playwrightCacheRoots = [
  process.env.PLAYWRIGHT_BROWSERS_PATH,
  path.join(process.env.HOME ?? "", ".cache", "ms-playwright"),
  path.join(process.env.USERPROFILE ?? "", "AppData", "Local", "ms-playwright"),
  "/home/seed/.cache/ms-playwright"
].filter((candidate): candidate is string => Boolean(candidate));

function resolveExistingChromiumExecutable(): string {
  const defaultExecutablePath = chromium.executablePath();
  if (fs.existsSync(defaultExecutablePath)) {
    return defaultExecutablePath;
  }

  const candidates = playwrightCacheRoots.flatMap((cacheRoot) => {
    if (!fs.existsSync(cacheRoot)) {
      return [];
    }

    return fs
      .readdirSync(cacheRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("chromium-"))
      .flatMap((entry) => [
        path.join(cacheRoot, entry.name, "chrome-linux64", "chrome"),
        path.join(cacheRoot, entry.name, "chrome-win", "chrome.exe")
      ])
      .filter((candidatePath) => fs.existsSync(candidatePath));
  }).sort().reverse();

  if (candidates.length === 0) {
    throw new Error("No local Playwright Chromium executable was found. Run `npx playwright install chromium` and try again.");
  }

  return candidates[0];
}

function startMockTranslationServer() {
  const requests: unknown[] = [];
  const fixtureRoutes = new Map<string, string>([
    ["/article", "article.html"],
    ["/article-layouts", "article-layouts.html"],
    ["/commerce-specs", "commerce-specs.html"],
    ["/docs-interactions", "docs-interactions.html"],
    ["/social-feed", "social-feed.html"],
    ["/social-nested-feed", "social-nested-feed.html"],
    ["/x-post-detail", "x-post-detail.html"],
    ["/search?q=antigravity", "google-serp.html"],
    ["/search?q=wireless+headphones&tbm=shop", "google-shopping.html"],
    ["/r/vibecoding/", "reddit-listing.html"],
    ["/r/ChatGPT/comments/abc123/example-post/", "reddit-detail.html"],
    ["/owner/repo", "github-repo.html"],
    ["/models", "openrouter-models.html"],
    ["/products/build-check", "producthunt-detail.html"]
  ]);
  const server = http.createServer((request, response) => {
    if (request.method === "GET" && request.url && fixtureRoutes.has(request.url)) {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(
        fs.readFileSync(path.join(projectRoot, "tests/browser/fixtures", fixtureRoutes.get(request.url) ?? ""), "utf8")
      );
      return;
    }

    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404);
      response.end();
      return;
    }

    let body = "";
    request.on("data", (chunk) => {
      body += String(chunk);
    });
    request.on("end", () => {
      const payload = JSON.parse(body) as {
        messages?: Array<{ role: string; content: string }>;
      };
      requests.push(payload);
      const userMessage = payload.messages?.find((message) => message.role === "user");
      const userPayload = JSON.parse(userMessage?.content ?? "{}") as {
        blocks?: Array<{ blockId: string; sourceText: string }>;
      };
      const translatedBlocks = Object.fromEntries(
        (userPayload.blocks ?? []).map((block) => [block.blockId, `中文翻译：${block.sourceText}`])
      );

      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify(translatedBlocks)
              }
            }
          ]
        })
      );
    });
  });

  return new Promise<{
    origin: string;
    requests: unknown[];
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Mock server did not expose a TCP address.");
      }

      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        port: address.port,
        requests,
        close: () =>
          new Promise<void>((closeResolve, closeReject) => {
            server.close((error) => {
              if (error) {
                closeReject(error);
                return;
              }
              closeResolve();
            });
          })
      });
    });
  });
}

async function launchExtensionContext(userDataDir: string) {
  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: resolveExistingChromiumExecutable(),
    headless: false,
    args: [
      `--disable-extensions-except=${projectRoot}`,
      `--load-extension=${projectRoot}`
    ]
  });

  let [background] = context.serviceWorkers();
  if (!background) {
    background = await context.waitForEvent("serviceworker");
  }

  return { context, background };
}

async function configureMockTranslator(background: Awaited<ReturnType<typeof launchExtensionContext>>["background"], apiBaseUrl: string) {
  await background.evaluate(
    async ({ baseUrl }) => {
      await chrome.storage.local.set({
        extensionConfig: {
          apiBaseUrl: baseUrl,
          apiOrigin: "",
          apiKey: "test-key",
          model: "test-model",
          translateTitles: true,
          translateShortContentBlocks: true,
          targetLanguage: "zh-CN"
        }
      });
    },
    { baseUrl: apiBaseUrl }
  );
}

async function injectAndActivate(background: Awaited<ReturnType<typeof launchExtensionContext>>["background"], tabId: number) {
  await background.evaluate(async (targetTabId) => {
    await chrome.scripting.executeScript({
      target: { tabId: targetTabId },
      files: ["dist/content.js"]
    });
    await chrome.tabs.sendMessage(targetTabId, { type: "page/activate", tabId: targetTabId });
  }, tabId);
}

function buildFixtureUrl(port: number, pathname: string) {
  return `http://127.0.0.1:${port}${pathname}`;
}

test("loads the unpacked extension options page from emitted assets", async () => {
  const userDataDir = test.info().outputPath("user-data");
  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: resolveExistingChromiumExecutable(),
    headless: false,
    args: [
      `--disable-extensions-except=${projectRoot}`,
      `--load-extension=${projectRoot}`
    ]
  });

  try {
    let [background] = context.serviceWorkers();
    if (!background) {
      background = await context.waitForEvent("serviceworker");
    }

    const extensionId = background.url().split("/")[2];
    const optionsPage = await context.newPage();
    await optionsPage.goto(`chrome-extension://${extensionId}/dist/options.html`);

    await expect(optionsPage.locator("h1")).toHaveText("Options");
    await expect(optionsPage.locator("[name='apiBaseUrl']")).toBeVisible();
    await expect(optionsPage.locator("[name='translateTitles']")).toBeChecked();
    await expect(optionsPage.locator("[name='translateShortContentBlocks']")).toBeChecked();
  } finally {
    await context.close();
  }
});

test("translates a visible webpage block through the extension background flow", async () => {
  const mockServer = await startMockTranslationServer();
  const userDataDir = test.info().outputPath("translate-user-data");
  const { context, background } = await launchExtensionContext(userDataDir);

  try {
    await configureMockTranslator(background, `${mockServer.origin}/v1/chat/completions`);

    const articlePage = await context.newPage();
    await articlePage.goto(`${mockServer.origin}/article`);
    const [tab] = await background.evaluate(async () => chrome.tabs.query({ active: true, currentWindow: true }));

    await injectAndActivate(background, tab.id);

    await expect(articlePage.locator("[data-bilingual-translator-owned='true']").first()).toContainText("中文翻译");
    await expect(articlePage.locator("[data-bilingual-translator-pill='true']")).toContainText("Translated");
    expect(mockServer.requests.length).toBeGreaterThan(0);
  } finally {
    await context.close();
    await mockServer.close();
  }
});

test("handles Google search result titles, snippets, videos, questions, and knowledge panels", async () => {
  const mockServer = await startMockTranslationServer();
  const userDataDir = test.info().outputPath("google-serp-user-data");
  const { context, background } = await launchExtensionContext(userDataDir);

  try {
    await configureMockTranslator(background, `${mockServer.origin}/v1/chat/completions`);

    const page = await context.newPage();
    await page.goto(buildFixtureUrl(mockServer.port, "/search?q=antigravity"));
    await page.bringToFront();
    const [tab] = await background.evaluate(async () => chrome.tabs.query({ active: true, currentWindow: true }));

    await injectAndActivate(background, tab.id);

    await expect(page.locator(".MjjYud").first().locator("[data-bilingual-translator-owned='true']")).toHaveCount(2);
    await expect(page.locator(".MjjYud").first().locator("[data-bilingual-translator-owned='true']").first()).toContainText(
      "中文翻译"
    );
    await expect(page.locator(".VwiC3b + [data-bilingual-translator-owned='true']").first()).toContainText("中文翻译");
    await expect(page.locator(".hgKElc + [data-bilingual-translator-owned='true']").first()).toContainText("中文翻译");
    await expect(page.locator(".s3v9rd + [data-bilingual-translator-owned='true']").first()).toContainText("中文翻译");

    await page.locator(".related-question-pair").scrollIntoViewIfNeeded();
    await expect(page.locator(".related-question-pair [data-bilingual-translator-owned='true']").first()).toContainText(
      "中文翻译"
    );

    await page.locator(".kp-wholepage").scrollIntoViewIfNeeded();
    await expect(page.locator(".kp-wholepage [data-bilingual-translator-owned='true']").first()).toContainText("中文翻译");
  } finally {
    await context.close();
    await mockServer.close();
  }
});

test("handles Google Shopping waterfall cards as title, description, and price blocks", async () => {
  const mockServer = await startMockTranslationServer();
  const userDataDir = test.info().outputPath("google-shopping-user-data");
  const { context, background } = await launchExtensionContext(userDataDir);

  try {
    await configureMockTranslator(background, `${mockServer.origin}/v1/chat/completions`);

    const page = await context.newPage();
    await page.goto(buildFixtureUrl(mockServer.port, "/search?q=wireless+headphones&tbm=shop"));
    await page.bringToFront();
    const [tab] = await background.evaluate(async () => chrome.tabs.query({ active: true, currentWindow: true }));

    await injectAndActivate(background, tab.id);

    await expect(page.locator("[data-shopping-result] [data-shopping-link] + [data-bilingual-translator-owned='true']").first()).toContainText(
      "中文翻译"
    );
    await expect(
      page.locator("[data-shopping-result] [data-shopping-description] + [data-bilingual-translator-owned='true']").first()
    ).toContainText("中文翻译");
    await expect(page.locator("[data-shopping-result] [data-shopping-price] + [data-bilingual-translator-owned='true']").first()).toContainText(
      "中文翻译"
    );
  } finally {
    await context.close();
    await mockServer.close();
  }
});

test("keeps generic docs tabs and accordion content scoped to visible panels only", async () => {
  const mockServer = await startMockTranslationServer();
  const userDataDir = test.info().outputPath("docs-interactions-user-data");
  const { context, background } = await launchExtensionContext(userDataDir);

  try {
    await configureMockTranslator(background, `${mockServer.origin}/v1/chat/completions`);

    const page = await context.newPage();
    await page.goto(buildFixtureUrl(mockServer.port, "/docs-interactions"));
    await page.bringToFront();
    const [tab] = await background.evaluate(async () => chrome.tabs.query({ active: true, currentWindow: true }));

    await injectAndActivate(background, tab.id);

    await expect(page.locator("#visible-tab p + [data-bilingual-translator-owned='true']")).toContainText("中文翻译");
    await expect(page.locator("#open-accordion p + [data-bilingual-translator-owned='true']")).toContainText("中文翻译");
    await expect(page.locator("#hidden-tab [data-bilingual-translator-owned='true']")).toHaveCount(0);
    await expect(page.locator("#closed-accordion [data-bilingual-translator-owned='true']")).toHaveCount(0);
  } finally {
    await context.close();
    await mockServer.close();
  }
});

test("translates social-feed body, quote block, and media caption without touching action chrome", async () => {
  const mockServer = await startMockTranslationServer();
  const userDataDir = test.info().outputPath("social-feed-user-data");
  const { context, background } = await launchExtensionContext(userDataDir);

  try {
    await configureMockTranslator(background, `${mockServer.origin}/v1/chat/completions`);

    const page = await context.newPage();
    await page.goto(buildFixtureUrl(mockServer.port, "/social-feed"));
    await page.bringToFront();
    const [tab] = await background.evaluate(async () => chrome.tabs.query({ active: true, currentWindow: true }));

    await injectAndActivate(background, tab.id);

    await expect(page.locator("#social-post p + [data-bilingual-translator-owned='true']").first()).toContainText("中文翻译");
    await expect(page.locator("#social-post blockquote + [data-bilingual-translator-owned='true']")).toContainText("中文翻译");
    await expect(page.locator("#social-post figcaption + [data-bilingual-translator-owned='true']")).toContainText("中文翻译");
    await expect(page.locator("#social-post footer [data-bilingual-translator-owned='true']")).toHaveCount(0);
  } finally {
    await context.close();
    await mockServer.close();
  }
});

test("keeps nested quote cards translated as separate blocks without touching action chrome", async () => {
  const mockServer = await startMockTranslationServer();
  const userDataDir = test.info().outputPath("social-nested-feed-user-data");
  const { context, background } = await launchExtensionContext(userDataDir);

  try {
    await configureMockTranslator(background, `${mockServer.origin}/v1/chat/completions`);

    const page = await context.newPage();
    await page.goto(buildFixtureUrl(mockServer.port, "/social-nested-feed"));
    await page.bringToFront();
    const [tab] = await background.evaluate(async () => chrome.tabs.query({ active: true, currentWindow: true }));

    await injectAndActivate(background, tab.id);

    await expect(page.locator("#social-post p + [data-bilingual-translator-owned='true']").first()).toContainText("中文翻译");
    await expect(page.locator("#outer-quote + [data-bilingual-translator-owned='true']")).toContainText("中文翻译");
    await page.locator("#inner-quote").scrollIntoViewIfNeeded();
    await expect(
      page.locator("#inner-quote + [data-bilingual-translator-owned='true'], #inner-quote [data-bilingual-translator-owned='true']").first()
    ).toContainText("中文翻译");
    await expect(page.locator("#social-post footer [data-bilingual-translator-owned='true']")).toHaveCount(0);
  } finally {
    await context.close();
    await mockServer.close();
  }
});

test("translates X-style tweet bodies and quoted posts without touching page chrome", async () => {
  const mockServer = await startMockTranslationServer();
  const userDataDir = test.info().outputPath("x-post-detail-user-data");
  const { context, background } = await launchExtensionContext(userDataDir);

  try {
    await configureMockTranslator(background, `${mockServer.origin}/v1/chat/completions`);

    const page = await context.newPage();
    await page.goto(buildFixtureUrl(mockServer.port, "/x-post-detail"));
    await page.bringToFront();
    const [tab] = await background.evaluate(async () => chrome.tabs.query({ active: true, currentWindow: true }));

    await injectAndActivate(background, tab.id);

    await expect(page.locator("[data-bilingual-translator-inline='true']")).toHaveCount(3);
    await expect(page.locator("#primary-tweet-text")).toHaveAttribute(
      "data-bilingual-translator-inline-text",
      "中文翻译：Closing this week. Much of the teams building ChatGPT, Codex and OpenClaw will be there."
    );
    await expect(page.locator("#quote-content")).toHaveAttribute("data-bilingual-translator-inline-text", /中文翻译/);
    await expect(page.locator("#quoted-tweet-text")).not.toHaveAttribute("data-bilingual-translator-inline", "true");
    expect(await page.locator("#quote-content").evaluate((element) => {
      const source = element.querySelector<HTMLElement>("#quoted-tweet-text")!;
      return source.scrollHeight > source.clientHeight && element.clientHeight > source.clientHeight;
    })).toBe(true);
    await expect(page.locator("#reply-tweet-text")).toHaveAttribute("data-bilingual-translator-inline-text", /中文翻译/);
    await expect(page.locator("#chinese-tweet-text")).not.toHaveAttribute("data-bilingual-translator-inline", "true");
    expect(JSON.stringify(mockServer.requests)).not.toContain("这是一条已经使用简体中文书写的帖子");
    await expect(page.locator("header [data-bilingual-translator-owned='true']")).toHaveCount(0);
    await expect(page.locator("nav [data-bilingual-translator-owned='true']")).toHaveCount(0);
    await expect(page.locator("aside [data-bilingual-translator-owned='true']")).toHaveCount(0);
    await expect(page.locator("[role='group'] [data-bilingual-translator-owned='true']")).toHaveCount(0);
  } finally {
    await context.close();
    await mockServer.close();
  }
});

test("retranslates an X-style tweet body when a virtualized node reuses the same DOM element", async () => {
  const mockServer = await startMockTranslationServer();
  const userDataDir = test.info().outputPath("x-post-detail-reused-node-user-data");
  const { context, background } = await launchExtensionContext(userDataDir);

  try {
    await configureMockTranslator(background, `${mockServer.origin}/v1/chat/completions`);

    const page = await context.newPage();
    await page.goto(buildFixtureUrl(mockServer.port, "/x-post-detail"));
    await page.bringToFront();
    const [tab] = await background.evaluate(async () => chrome.tabs.query({ active: true, currentWindow: true }));

    await injectAndActivate(background, tab.id);

    const primaryTweetTranslation = page.locator("#primary-tweet-text[data-bilingual-translator-inline='true']");
    await expect(primaryTweetTranslation).toHaveAttribute(
      "data-bilingual-translator-inline-text",
      "中文翻译：Closing this week. Much of the teams building ChatGPT, Codex and OpenClaw will be there."
    );

    await page.locator("#reuse-tweet-node").click();

    await expect(primaryTweetTranslation).toHaveAttribute(
      "data-bilingual-translator-inline-text",
      "中文翻译：Updated text from a reused virtualized X post node."
    );
    await expect(primaryTweetTranslation).not.toHaveAttribute("data-bilingual-translator-inline-text", /Closing this week/);
    await expect(page.locator("#primary-tweet-text[data-bilingual-translator-inline='true']")).toHaveCount(1);
  } finally {
    await context.close();
    await mockServer.close();
  }
});

test("groups generic commerce specification tables, description lists, and key-value grids into stable translated blocks", async () => {
  const mockServer = await startMockTranslationServer();
  const userDataDir = test.info().outputPath("commerce-specs-user-data");
  const { context, background } = await launchExtensionContext(userDataDir);

  try {
    await configureMockTranslator(background, `${mockServer.origin}/v1/chat/completions`);

    const page = await context.newPage();
    await page.goto(buildFixtureUrl(mockServer.port, "/commerce-specs"));
    await page.bringToFront();
    const [tab] = await background.evaluate(async () => chrome.tabs.query({ active: true, currentWindow: true }));

    await injectAndActivate(background, tab.id);

    await expect(page.locator("#spec-table + [data-bilingual-translator-owned='true']")).toContainText("中文翻译");
    await expect(page.locator("#spec-list + [data-bilingual-translator-owned='true']")).toContainText("中文翻译");
    await expect(page.locator("#spec-grid + [data-bilingual-translator-owned='true']")).toContainText("中文翻译");
  } finally {
    await context.close();
    await mockServer.close();
  }
});

test("keeps generic article translations aligned with centered reading columns", async () => {
  const mockServer = await startMockTranslationServer();
  const userDataDir = test.info().outputPath("article-layouts-user-data");
  const { context, background } = await launchExtensionContext(userDataDir);

  try {
    await configureMockTranslator(background, `${mockServer.origin}/v1/chat/completions`);

    const page = await context.newPage();
    await page.goto(buildFixtureUrl(mockServer.port, "/article-layouts"));
    await page.bringToFront();
    const [tab] = await background.evaluate(async () => chrome.tabs.query({ active: true, currentWindow: true }));

    await injectAndActivate(background, tab.id);

    const mediumParagraph = page.locator("#medium-paragraph");
    const mediumTranslation = page.locator("#medium-paragraph + [data-bilingual-translator-owned='true']");
    await expect(mediumTranslation).toContainText("中文翻译");
    await expect(mediumTranslation).toHaveCSS("width", await mediumParagraph.evaluate((node) => getComputedStyle(node).width));
    await expect(mediumTranslation).toHaveCSS(
      "margin-left",
      await mediumParagraph.evaluate((node) => getComputedStyle(node).marginLeft)
    );

    const heroTitle = page.locator("#hero-title");
    const heroTitleTranslation = page.locator(".hero-like [data-bilingual-translator-owned='true']").filter({
      hasText: "中文翻译：Trending"
    });
    const heroSummary = page.locator("#hero-summary");
    const heroSummaryTranslation = page.locator(".hero-like [data-bilingual-translator-owned='true']").filter({
      hasText: "中文翻译：See what the GitHub community is most excited about today."
    });

    await expect(heroTitleTranslation).toContainText("中文翻译");
    await expect(heroSummaryTranslation).toContainText("中文翻译");
    await expect(heroTitleTranslation).toHaveCSS("text-align", "center");
    await expect(heroSummaryTranslation).toHaveCSS("text-align", "center");

    const heroTitleBox = await heroTitle.boundingBox();
    const heroTitleTranslationBox = await heroTitleTranslation.boundingBox();
    const heroSummaryBox = await heroSummary.boundingBox();
    const heroSummaryTranslationBox = await heroSummaryTranslation.boundingBox();

    if (!heroTitleBox || !heroTitleTranslationBox || !heroSummaryBox || !heroSummaryTranslationBox) {
      throw new Error("Centered hero layout did not produce layout boxes.");
    }

    expect(Math.abs(heroTitleBox.x + heroTitleBox.width / 2 - (heroTitleTranslationBox.x + heroTitleTranslationBox.width / 2))).toBeLessThan(6);
    expect(
      Math.abs(heroSummaryBox.x + heroSummaryBox.width / 2 - (heroSummaryTranslationBox.x + heroSummaryTranslationBox.width / 2))
    ).toBeLessThan(6);
  } finally {
    await context.close();
    await mockServer.close();
  }
});

test("renders Reddit listing title and preview translations under their own source blocks", async () => {
  const mockServer = await startMockTranslationServer();
  const userDataDir = test.info().outputPath("reddit-listing-user-data");
  const { context, background } = await launchExtensionContext(userDataDir);

  try {
    await configureMockTranslator(background, `${mockServer.origin}/v1/chat/completions`);

    const page = await context.newPage();
    await page.goto(buildFixtureUrl(mockServer.port, "/r/vibecoding/"));
    await page.bringToFront();
    const [tab] = await background.evaluate(async () => chrome.tabs.query({ active: true, currentWindow: true }));

    await injectAndActivate(background, tab.id);

    await expect(
      page.locator("shreddit-post [data-post-click-location='title'] + [data-bilingual-translator-owned='true']").first()
    ).toContainText(
      "中文翻译"
    );
    await expect(
      page.locator("shreddit-post [data-post-click-location='text-body'] + [data-bilingual-translator-owned='true']").first()
    ).toContainText(
      "中文翻译"
    );
    await expect(page.locator("#post-2 [data-post-click-location='title'] + [data-bilingual-translator-owned='true']")).toContainText(
      "中文翻译"
    );
    await expect(page.locator("#post-3 .md.feed-card-text-preview + [data-bilingual-translator-owned='true']")).toContainText(
      "中文翻译"
    );
    await expect(page.locator("#post-4 [data-post-click-location='title'] + [data-bilingual-translator-owned='true']")).toContainText(
      "中文翻译"
    );
  } finally {
    await context.close();
    await mockServer.close();
  }
});

test("keeps Reddit detail translations segmented and anchors the title translation below the title", async () => {
  const mockServer = await startMockTranslationServer();
  const userDataDir = test.info().outputPath("reddit-detail-user-data");
  const { context, background } = await launchExtensionContext(userDataDir);

  try {
    await configureMockTranslator(background, `${mockServer.origin}/v1/chat/completions`);

    const page = await context.newPage();
    await page.goto(buildFixtureUrl(mockServer.port, "/r/ChatGPT/comments/abc123/example-post/"));
    await page.bringToFront();
    const [tab] = await background.evaluate(async () => chrome.tabs.query({ active: true, currentWindow: true }));

    await injectAndActivate(background, tab.id);

    await expect(page.locator("[slot='title'] + [data-bilingual-translator-owned='true']")).toHaveCount(1);
    await expect(page.locator("[slot='title'] + [data-bilingual-translator-owned='true']")).toContainText("中文翻译");
    await expect(page.locator("p + [data-bilingual-translator-owned='true']").first()).toContainText("中文翻译");
    await expect(page.locator("shreddit-comment[thingid='t1_alpha'] p + [data-bilingual-translator-owned='true']")).toHaveCount(1);
    await expect(page.locator("shreddit-comment[thingid='t1_beta'] p + [data-bilingual-translator-owned='true']")).toHaveCount(1);
    await expect(page.locator("shreddit-comment[thingid='t1_gamma'] [data-bilingual-translator-owned='true']")).toHaveCount(0);
  } finally {
    await context.close();
    await mockServer.close();
  }
});

test("expands GitHub README and OpenRouter model cards when translations are inserted", async () => {
  const mockServer = await startMockTranslationServer();
  const userDataDir = test.info().outputPath("github-openrouter-user-data");
  const { context, background } = await launchExtensionContext(userDataDir);

  try {
    await configureMockTranslator(background, `${mockServer.origin}/v1/chat/completions`);

    const githubPage = await context.newPage();
    await githubPage.goto(buildFixtureUrl(mockServer.port, "/owner/repo"));
    await githubPage.bringToFront();
    const [githubTab] = await background.evaluate(async () => chrome.tabs.query({ active: true, currentWindow: true }));
    await injectAndActivate(background, githubTab.id);

    await expect(githubPage.locator("#readme")).toHaveAttribute("data-bilingual-translator-expanded", "true");

    const openRouterPage = await context.newPage();
    await openRouterPage.goto(buildFixtureUrl(mockServer.port, "/models"));
    await openRouterPage.bringToFront();
    const tabs = await background.evaluate(async () => chrome.tabs.query({ active: true, currentWindow: true }));
    const openRouterTab = tabs.at(-1);
    if (!openRouterTab?.id) {
      throw new Error("OpenRouter tab did not resolve to a numeric id.");
    }
    await injectAndActivate(background, openRouterTab.id);

    const firstRow = openRouterPage.locator(".virtual-row").first();
    const secondRow = openRouterPage.locator(".virtual-row").nth(1);
    await expect(firstRow).toHaveAttribute("data-bilingual-translator-expanded", "true");
    await expect(openRouterPage.locator(".virtual-row [data-bilingual-translator-owned='true']").first()).toContainText(
      "中文翻译"
    );

    const firstBox = await firstRow.boundingBox();
    const secondBox = await secondRow.boundingBox();
    if (!firstBox || !secondBox) {
      throw new Error("OpenRouter virtual rows did not produce layout boxes.");
    }
    expect(secondBox.y).toBeGreaterThanOrEqual(firstBox.y + firstBox.height - 1);
  } finally {
    await context.close();
    await mockServer.close();
  }
});

test("anchors Product Hunt title translations below the first summary paragraph", async () => {
  const mockServer = await startMockTranslationServer();
  const userDataDir = test.info().outputPath("producthunt-user-data");
  const { context, background } = await launchExtensionContext(userDataDir);

  try {
    await configureMockTranslator(background, `${mockServer.origin}/v1/chat/completions`);

    const page = await context.newPage();
    await page.goto(buildFixtureUrl(mockServer.port, "/products/build-check"));
    await page.bringToFront();
    const [tab] = await background.evaluate(async () => chrome.tabs.query({ active: true, currentWindow: true }));

    await injectAndActivate(background, tab.id);

    await expect(page.locator("[data-producthunt-main] p + [data-bilingual-translator-owned='true']").first()).toContainText(
      "中文翻译"
    );
  } finally {
    await context.close();
    await mockServer.close();
  }
});
