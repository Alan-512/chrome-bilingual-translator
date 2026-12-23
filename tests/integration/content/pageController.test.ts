// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";

import { createPageController } from "../../../src/content/pageController";

function createNoopObserverCoordinator() {
  return {
    start() {},
    observeCandidates() {},
    disconnect() {}
  };
}

function mockElementRect(element: HTMLElement, top: number, bottom: number) {
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
    top,
    bottom,
    left: 0,
    right: 0,
    width: 0,
    height: bottom - top,
    x: 0,
    y: top,
    toJSON() {}
  } as DOMRect);
}

async function settlePromises(iterations = 6) {
  for (let index = 0; index < iterations; index += 1) {
    await Promise.resolve();
  }
}

describe("pageController", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    document.body.innerHTML = `
      <main>
        <h2>Build Check</h2>
        <p>Hello world from a real content paragraph.</p>
      </main>
    `;
  });

  it("activates, translates visible content once, and reports active state", async () => {
    const requestTranslations = vi.fn(async (blocks) =>
      Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );
    const reportPageState = vi.fn(async () => {});

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState,
      createObserverCoordinator: createNoopObserverCoordinator
    });

    await controller.activate();

    expect(requestTranslations).toHaveBeenCalledTimes(1);
    expect(reportPageState).toHaveBeenNthCalledWith(1, {
      enabled: true,
      translatedBlockCount: 0,
      pendingRequestCount: 0
    });
    expect(reportPageState).toHaveBeenNthCalledWith(2, {
      enabled: true,
      translatedBlockCount: 0,
      pendingRequestCount: 2
    });
    expect(reportPageState).toHaveBeenNthCalledWith(3, {
      enabled: true,
      translatedBlockCount: 2,
      pendingRequestCount: 0
    });
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(2);

    await controller.activate();
    expect(requestTranslations).toHaveBeenCalledTimes(1);
    await controller.deactivate();
  });

  it("skips unchanged translations, reuses that decision on rebuilt nodes, and translates changed content", async () => {
    document.body.innerHTML = `<main><p id="source">已经是中文。 无需翻译。</p><p id="foreign">Translate this paragraph.</p></main>`;
    const requestTranslations = vi.fn(async (blocks: Array<{ blockId: string; sourceText: string }>) =>
      Object.fromEntries(blocks.map((block) => [block.blockId, block.sourceText.startsWith("已经")
        ? "已经是中文。\n无需翻译。"
        : `ZH:${block.sourceText}`]))
    );
    const reportPageState = vi.fn(async () => {});
    const controller = createPageController(document, {
      requestTranslations,
      reportPageState,
      createObserverCoordinator: createNoopObserverCoordinator
    });

    await controller.activate();
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(1);
    expect(document.querySelector("#source + [data-bilingual-translator-owned='true']")).toBeNull();
    expect(reportPageState).toHaveBeenLastCalledWith({ enabled: true, translatedBlockCount: 1, pendingRequestCount: 0 });

    document.querySelector("#source")!.outerHTML = `<p id="source">已经是中文。 无需翻译。</p>`;
    await controller.rescan();
    expect(requestTranslations).toHaveBeenCalledTimes(1);
    expect(document.querySelector("#source + [data-bilingual-translator-owned='true']")).toBeNull();

    document.querySelector("#source")!.textContent = "A new English paragraph.";
    await controller.rescan();
    expect(requestTranslations).toHaveBeenCalledTimes(2);
    expect(document.querySelector("#source + [data-bilingual-translator-owned='true']")?.textContent).toBe("ZH:A new English paragraph.");
    await controller.deactivate();
  });

  it("translates newly visible blocks lazily through the observer callback", async () => {
    let visibleSettledCallback: ((elements: HTMLElement[]) => void) | undefined;
    const requestTranslations = vi.fn(async (blocks) =>
      Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      isElementReadyForTranslation: (element) => element.tagName === "H2",
      createObserverCoordinator: () => ({
        start(_candidates, callbacks) {
          visibleSettledCallback = callbacks.onVisibleSettled;
        },
        observeCandidates() {},
        disconnect() {}
      })
    });

    await controller.activate();

    expect(requestTranslations).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(1);

    const paragraph = document.querySelector("p") as HTMLElement;
    visibleSettledCallback?.([paragraph]);

    await settlePromises();

    expect(requestTranslations).toHaveBeenCalledTimes(2);
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(2);
    await controller.deactivate();
  });

  it("uses viewport proximity as the default initial translation gate", async () => {
    let visibleSettledCallback: ((elements: HTMLElement[]) => void) | undefined;
    const requestTranslations = vi.fn(async (blocks) =>
      Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );
    const heading = document.querySelector("h2") as HTMLElement;
    const paragraph = document.querySelector("p") as HTMLElement;
    mockElementRect(heading, 20, 44);
    mockElementRect(paragraph, 5000, 5030);

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: () => ({
        start(_candidates, callbacks) {
          visibleSettledCallback = callbacks.onVisibleSettled;
        },
        observeCandidates() {},
        disconnect() {}
      })
    });

    await controller.activate();

    expect(requestTranslations).toHaveBeenCalledTimes(1);
    expect(requestTranslations.mock.calls[0]?.[0]).toHaveLength(1);
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(1);

    visibleSettledCallback?.([paragraph]);
    await settlePromises();

    expect(requestTranslations).toHaveBeenCalledTimes(2);
    expect(requestTranslations.mock.calls[1]?.[0]).toHaveLength(1);
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(2);
    await controller.deactivate();
  });

  it("rescans new content and skips blocks that were already translated", async () => {
    const requestTranslations = vi.fn(async (blocks) =>
      Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: createNoopObserverCoordinator
    });

    await controller.activate();

    const newParagraph = document.createElement("p");
    newParagraph.textContent = "A newly appended paragraph.";
    document.querySelector("main")?.appendChild(newParagraph);

    await controller.rescan();

    expect(requestTranslations).toHaveBeenCalledTimes(2);
    expect(requestTranslations.mock.calls[1]?.[0]).toHaveLength(1);
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(3);
    await controller.deactivate();
  });

  it("retranslates a reused DOM block when its source text changes", async () => {
    const requestTranslations = vi.fn(async (blocks) =>
      Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: createNoopObserverCoordinator
    });

    await controller.activate();

    const paragraph = document.querySelector("p") as HTMLElement;
    paragraph.textContent = "Updated text from a reused virtualized feed node.";

    await controller.rescan();

    expect(requestTranslations).toHaveBeenCalledTimes(2);
    expect(requestTranslations.mock.calls[1]?.[0]).toEqual([
      expect.objectContaining({ sourceText: "Updated text from a reused virtualized feed node." })
    ]);
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(2);
    expect(document.body.textContent).not.toContain("ZH:Hello world from a real content paragraph.");
    expect(document.body.textContent).toContain("ZH:Updated text from a reused virtualized feed node.");
    await controller.deactivate();
  });

  it("translates Reddit feed card titles and preview bodies as separate listing blocks", async () => {
    window.history.replaceState({}, "", "/r/codex/");
    document.body.innerHTML = `
      <main>
        <shreddit-post>
          <a href="/r/codex/comments/abc123/example-post/" data-post-click-location="title">
            <h3>Kimi k2.6 Code Preview might be the current Open-code SOTA.</h3>
          </a>
          <div data-post-click-location="text-body">
            <p>I might be overhyping this, but I'm genuinely blown away right now.</p>
            <p>I've been testing it on a heavy production-level task.</p>
          </div>
        </shreddit-post>
      </main>
    `;

    const requestTranslations = vi.fn(async (blocks) =>
      Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: createNoopObserverCoordinator
    });

    await controller.activate();

    expect(requestTranslations).toHaveBeenCalledTimes(1);
    expect(requestTranslations.mock.calls[0]?.[0]).toEqual([
      {
        blockId: expect.any(String),
        sourceText: "Kimi k2.6 Code Preview might be the current Open-code SOTA."
      },
      {
        blockId: expect.any(String),
        sourceText:
          "I might be overhyping this, but I'm genuinely blown away right now.\n\n" +
          "I've been testing it on a heavy production-level task."
      }
    ]);

    const title = document.querySelector("[data-post-click-location='title']") as HTMLElement;
    const previewBody = document.querySelector("[data-post-click-location='text-body']") as HTMLElement;
    const titleTranslation = title.nextElementSibling as HTMLElement;
    const bodyTranslation = previewBody.nextElementSibling as HTMLElement;
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(2);
    expect(titleTranslation?.dataset.bilingualTranslatorOwned).toBe("true");
    expect(bodyTranslation?.dataset.bilingualTranslatorOwned).toBe("true");
    expect(titleTranslation?.textContent).toContain("ZH:Kimi k2.6 Code Preview might be the current Open-code SOTA.");
    expect(bodyTranslation?.textContent).toContain("ZH:I might be overhyping this, but I'm genuinely blown away right now.");
    await controller.deactivate();
  });

  it("translates Reddit image, link-preview, and title-only cards using per-card anchors instead of assuming text-body exists", async () => {
    window.history.replaceState({}, "", "/r/codex/");
    document.body.innerHTML = `
      <main>
        <shreddit-post id="image-post">
          <a href="/r/codex/comments/def456/image-post/" data-post-click-location="title">
            <h3>RATE LIMIT RESET</h3>
          </a>
          <figure><img src="/mock-image.png" alt="Screenshot" /></figure>
        </shreddit-post>
        <shreddit-post id="link-post">
          <a href="/r/codex/comments/ghi789/link-post/" data-post-click-location="title">
            <h3>OpenClaw is Linux for agents.</h3>
          </a>
          <div class="md feed-card-text-preview">
            <p>We built the Mac. Same Opus 4.7, cloud-native, managed infrastructure.</p>
          </div>
        </shreddit-post>
        <shreddit-post id="title-only-post">
          <a href="/r/codex/comments/jkl012/title-only/" data-post-click-location="title">
            <h3>Need a better way to review AI-generated UI quickly</h3>
          </a>
        </shreddit-post>
      </main>
    `;

    const requestTranslations = vi.fn(async (blocks) =>
      Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: createNoopObserverCoordinator
    });

    await controller.activate();

    expect(requestTranslations).toHaveBeenCalledTimes(1);
    expect(requestTranslations.mock.calls[0]?.[0].map((block: { sourceText: string }) => block.sourceText)).toEqual([
      "RATE LIMIT RESET",
      "OpenClaw is Linux for agents.",
      "We built the Mac. Same Opus 4.7, cloud-native, managed infrastructure.",
      "Need a better way to review AI-generated UI quickly"
    ]);
    expect(document.querySelector("#image-post [data-post-click-location='title'] + [data-bilingual-translator-owned='true']")).not.toBeNull();
    expect(document.querySelector("#link-post .md.feed-card-text-preview + [data-bilingual-translator-owned='true']")).not.toBeNull();
    expect(document.querySelector("#title-only-post [data-post-click-location='title'] + [data-bilingual-translator-owned='true']")).not.toBeNull();
    await controller.deactivate();
  });

  it("observes dynamically added content without translating it until it becomes visible", async () => {
    let mutationCallback: (() => void) | undefined;
    let visibleSettledCallback: ((elements: HTMLElement[]) => void) | undefined;
    const observedElements: HTMLElement[] = [];
    const requestTranslations = vi.fn(async (blocks) =>
      Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: () => ({
        start(_candidates, callbacks) {
          visibleSettledCallback = callbacks.onVisibleSettled;
          mutationCallback = callbacks.onMutation;
        },
        observeCandidates(candidates) {
          observedElements.push(...candidates);
        },
        disconnect() {}
      })
    });

    await controller.activate();

    expect(requestTranslations).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(2);

    const newParagraph = document.createElement("p");
    newParagraph.textContent = "A lazy paragraph added later.";
    document.querySelector("main")?.appendChild(newParagraph);

    mutationCallback?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(observedElements).toContain(newParagraph);
    expect(requestTranslations).toHaveBeenCalledTimes(1);

    visibleSettledCallback?.([newParagraph]);
    await settlePromises();

    expect(requestTranslations).toHaveBeenCalledTimes(2);
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(3);
    await controller.deactivate();
  });

  it("translates Reddit nested replies only after a previously hidden comment thread is expanded and the page rescans", async () => {
    const requestTranslations = vi.fn(async (blocks) =>
      Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    window.history.replaceState({}, "", "/r/ChatGPT/comments/abc123/example-post/");
    document.body.innerHTML = `
      <main>
        <shreddit-post>
          <a slot="title">Detail title</a>
          <div slot="text-body">
            <p>Original post paragraph.</p>
          </div>
        </shreddit-post>
        <shreddit-comment thingid="t1_nested" id="reply-thread" aria-expanded="false">
          <div hidden aria-hidden="true">
            <div class="md" slot="comment">
              <p id="nested-reply">A nested reply that is loaded after the thread is expanded.</p>
            </div>
          </div>
        </shreddit-comment>
      </main>
    `;

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: createNoopObserverCoordinator
    });

    await controller.activate();
    expect(requestTranslations.mock.calls.flatMap((call) => call[0].map((block: { sourceText: string }) => block.sourceText))).not.toContain(
      "A nested reply that is loaded after the thread is expanded."
    );

    const replyThread = document.getElementById("reply-thread") as HTMLElement;
    const hiddenWrapper = replyThread.querySelector("div[hidden]") as HTMLElement;
    const nestedReply = document.getElementById("nested-reply") as HTMLElement;
    hiddenWrapper.hidden = false;
    hiddenWrapper.removeAttribute("hidden");
    hiddenWrapper.removeAttribute("aria-hidden");
    replyThread.setAttribute("aria-expanded", "true");

    await controller.rescan();

    expect(requestTranslations.mock.calls.flatMap((call) => call[0].map((block: { sourceText: string }) => block.sourceText))).toContain(
      "A nested reply that is loaded after the thread is expanded."
    );
    expect(nestedReply.nextElementSibling?.textContent).toContain("ZH:A nested reply that is loaded after the thread is expanded.");
    await controller.deactivate();
  });

  it("re-hydrates visible translations after the host rerenders the same content", async () => {
    let mutationCallback: (() => void) | undefined;
    const requestTranslations = vi.fn(async (blocks) =>
      Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: () => ({
        start(_candidates, callbacks) {
          mutationCallback = callbacks.onMutation;
        },
        observeCandidates() {},
        disconnect() {}
      })
    });

    await controller.activate();
    expect(requestTranslations).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(2);

    document.body.innerHTML = `
      <main>
        <h2>Build Check</h2>
        <p>Hello world from a real content paragraph.</p>
      </main>
    `;

    mutationCallback?.();
    await settlePromises();

    const translatedBlocks = Array.from(document.querySelectorAll("[data-bilingual-translator-owned='true']"));
    expect(requestTranslations).toHaveBeenCalledTimes(1);
    expect(translatedBlocks).toHaveLength(2);
    expect(translatedBlocks.every((node) => node.textContent?.includes("ZH:"))).toBe(true);
    await controller.deactivate();
  });

  it("re-hydrates translations when the host removes rendered translation nodes but keeps the same source elements", async () => {
    let mutationCallback: (() => void) | undefined;
    const requestTranslations = vi.fn(async (blocks) =>
      Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: () => ({
        start(_candidates, callbacks) {
          mutationCallback = callbacks.onMutation;
        },
        observeCandidates() {},
        disconnect() {}
      })
    });

    await controller.activate();
    expect(requestTranslations).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(2);

    document.querySelectorAll("[data-bilingual-translator-owned='true']").forEach((element) => element.remove());

    mutationCallback?.();
    await settlePromises();

    const translatedBlocks = Array.from(document.querySelectorAll("[data-bilingual-translator-owned='true']"));
    expect(requestTranslations).toHaveBeenCalledTimes(1);
    expect(translatedBlocks).toHaveLength(2);
    expect(translatedBlocks.every((node) => node.textContent?.includes("ZH:"))).toBe(true);
    await controller.deactivate();
  });

  it("re-hydrates adapter-backed content after rerender even when the DOM tag changes", async () => {
    let mutationCallback: (() => void) | undefined;
    const requestTranslations = vi.fn(async (blocks) =>
      Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    window.history.replaceState({}, "", "/github-repo");
    document.body.innerHTML = `
      <main>
        <section id="readme">
          <article class="markdown-body">
            <h1>Claude Code Game Studios</h1>
            <p>Turn a single Claude Code session into a full game development studio.</p>
          </article>
        </section>
      </main>
    `;

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: () => ({
        start(_candidates, callbacks) {
          mutationCallback = callbacks.onMutation;
        },
        observeCandidates() {},
        disconnect() {}
      })
    });

    await controller.activate();
    expect(requestTranslations).toHaveBeenCalledTimes(1);

    document.body.innerHTML = `
      <main>
        <section id="readme">
          <article class="markdown-body">
            <h2>Claude Code Game Studios</h2>
            <p>Turn a single Claude Code session into a full game development studio.</p>
          </article>
        </section>
      </main>
    `;

    mutationCallback?.();
    await settlePromises();

    const translatedBlocks = Array.from(document.querySelectorAll("[data-bilingual-translator-owned='true']"));
    expect(requestTranslations).toHaveBeenCalledTimes(1);
    expect(translatedBlocks).toHaveLength(2);
    expect(translatedBlocks.every((node) => node.textContent?.includes("ZH:"))).toBe(true);
    await controller.deactivate();
  });

  it("replaces stale rendered translations when virtualized content rerenders with the same adapter memory key", async () => {
    let mutationCallback: (() => void) | undefined;
    const requestTranslations = vi.fn(async (blocks: Array<{ blockId: string; sourceText: string }>) =>
      Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    window.history.replaceState({}, "", "/models");
    document.body.innerHTML = `
      <main>
        <ul>
          <li style="position: absolute; height: 120px; transform: translateY(0px);">
            <article class="model-card">
              <div data-testid="model-list-item">
                <a href="/openai/gpt-4o-mini-tts-2025-12-15">
                  <span>OpenAI: GPT-4o Mini TTS</span>
                </a>
                <a href="/openai/gpt-4o-mini-tts-2025-12-15">
                  GPT-4o Mini TTS is OpenAI's cost-efficient text-to-speech model.
                </a>
              </div>
            </article>
          </li>
        </ul>
      </main>
    `;

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: () => ({
        start(_candidates, callbacks) {
          mutationCallback = callbacks.onMutation;
        },
        observeCandidates() {},
        disconnect() {}
      })
    });

    await controller.activate();
    expect(requestTranslations).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(2);

    const modelListItem = document.querySelector("[data-testid='model-list-item']") as HTMLElement;
    modelListItem.innerHTML = `
      <a href="/openai/gpt-4o-mini-tts-2025-12-15">
        <span>OpenAI: GPT-4o Mini TTS</span>
      </a>
      <a href="/openai/gpt-4o-mini-tts-2025-12-15">
        GPT-4o Mini TTS is OpenAI's cost-efficient text-to-speech model.
      </a>
    `;

    mutationCallback?.();
    await settlePromises();

    const translatedBlocks = Array.from(document.querySelectorAll("[data-bilingual-translator-owned='true']"));
    expect(requestTranslations).toHaveBeenCalledTimes(1);
    expect(translatedBlocks).toHaveLength(2);
    expect(translatedBlocks.map((node) => node.textContent)).toEqual([
      "ZH:GPT-4o Mini TTS is OpenAI's cost-efficient text-to-speech model.",
      "ZH:OpenAI: GPT-4o Mini TTS"
    ]);
    await controller.deactivate();
  });

  it("keeps parallel social feed translations when duplicated host nodes share the same memory key", async () => {
    let mutationCallback: (() => void) | undefined;
    const requestTranslations = vi.fn(async (blocks: Array<{ blockId: string; sourceText: string }>) =>
      Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    window.history.replaceState({}, "", "/home");
    document.body.innerHTML = `
      <main>
        <article data-testid="tweet">
          <a href="/gdb/status/1234567890"><time>2h</time></a>
          <div data-testid="tweetText" lang="en">A duplicated social post that can overlap during virtualization.</div>
        </article>
      </main>
    `;

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: () => ({
        start(_candidates, callbacks) {
          mutationCallback = callbacks.onMutation;
        },
        observeCandidates() {},
        disconnect() {}
      })
    });

    await controller.activate();

    document.querySelector("main")?.insertAdjacentHTML(
      "beforeend",
      `
        <article data-testid="tweet">
          <a href="/gdb/status/1234567890"><time>2h</time></a>
          <div data-testid="tweetText" lang="en">A duplicated social post that can overlap during virtualization.</div>
        </article>
      `
    );

    mutationCallback?.();
    await settlePromises();

    expect(requestTranslations).toHaveBeenCalledTimes(1);
    expect(requestTranslations.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ sourceText: "A duplicated social post that can overlap during virtualization." })
    ]);
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(0);
    expect(document.querySelectorAll("[data-testid='tweetText'][data-bilingual-translator-inline='true']")).toHaveLength(2);
    expect(
      Array.from(document.querySelectorAll("[data-testid='tweetText'][data-bilingual-translator-inline='true']")).every((node) =>
        node.getAttribute("data-bilingual-translator-inline-text")?.includes("ZH:A duplicated social post")
      )
    ).toBe(true);
    await controller.deactivate();
  });

  it("rehydrates cached visible translations immediately but waits for settled visibility before requesting new text", async () => {
    let visibleCallback: ((elements: HTMLElement[]) => void) | undefined;
    let visibleSettledCallback: ((elements: HTMLElement[]) => void) | undefined;
    const requestTranslations = vi.fn(async (blocks: Array<{ blockId: string; sourceText: string }>) =>
      Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: () => ({
        start(_candidates, callbacks) {
          visibleCallback = callbacks.onVisible;
          visibleSettledCallback = callbacks.onVisibleSettled;
        },
        observeCandidates() {},
        disconnect() {}
      })
    });

    await controller.activate();
    expect(requestTranslations).toHaveBeenCalledTimes(1);

    document.querySelectorAll("[data-bilingual-translator-owned='true']").forEach((node) => node.remove());
    const cachedParagraph = document.querySelector("p") as HTMLElement;
    const newParagraph = document.createElement("p");
    newParagraph.textContent = "A never-before-seen paragraph that should wait until scroll settles.";
    document.querySelector("main")?.appendChild(newParagraph);

    visibleCallback?.([cachedParagraph, newParagraph]);
    await settlePromises();

    expect(requestTranslations).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("ZH:Hello world from a real content paragraph.");
    expect(document.body.textContent).not.toContain("ZH:A never-before-seen paragraph");

    visibleSettledCallback?.([newParagraph]);
    await settlePromises();

    expect(requestTranslations).toHaveBeenCalledTimes(2);
    expect(requestTranslations.mock.calls[1]?.[0]).toEqual([
      expect.objectContaining({
        sourceText: "A never-before-seen paragraph that should wait until scroll settles."
      })
    ]);
    await controller.deactivate();
  });

  it("does not queue the same visible content twice while its first request is still pending", async () => {
    let mutationCallback: (() => void) | undefined;
    let resolveTranslations: ((value: Record<string, string>) => void) | undefined;
    const requestTranslations = vi.fn(
      (blocks: Array<{ blockId: string; sourceText: string }>) =>
        new Promise<Record<string, string>>((resolve) => {
          resolveTranslations = resolve;
        })
    );

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: () => ({
        start(_candidates, callbacks) {
          mutationCallback = callbacks.onMutation;
        },
        observeCandidates() {},
        disconnect() {}
      })
    });

    const activationPromise = controller.activate();
    await settlePromises();
    expect(requestTranslations).toHaveBeenCalledTimes(1);

    document.body.innerHTML = `
      <main>
        <h2>Build Check</h2>
        <p>Hello world from a real content paragraph.</p>
      </main>
    `;
    mutationCallback?.();
    await settlePromises();

    expect(requestTranslations).toHaveBeenCalledTimes(1);

    const firstBatchBlocks = requestTranslations.mock.calls[0]?.[0] as Array<{ blockId: string; sourceText: string }>;
    resolveTranslations?.(
      Object.fromEntries(firstBatchBlocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    await activationPromise;

    const translatedBlocks = Array.from(document.querySelectorAll("[data-bilingual-translator-owned='true']"));
    expect(translatedBlocks).toHaveLength(2);
    expect(translatedBlocks.every((node) => node.textContent?.includes("ZH:"))).toBe(true);
    await controller.deactivate();
  });

  it("renders inline loading placeholders while translation is pending", async () => {
    let resolveTranslations: ((value: Record<string, string>) => void) | undefined;
    const requestTranslations = vi.fn(
      () =>
        new Promise<Record<string, string>>((resolve) => {
          resolveTranslations = resolve;
        })
    );

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: createNoopObserverCoordinator
    });

    const activationPromise = controller.activate();
    await settlePromises();

    const loadingBlocks = Array.from(document.querySelectorAll("[data-bilingual-translator-owned='true']"));
    expect(loadingBlocks).toHaveLength(2);
    expect(loadingBlocks[0]?.getAttribute("data-bilingual-translator-state")).toBe("loading");
    expect(loadingBlocks[0]?.textContent).toContain("Translating");
    expect(requestTranslations).toHaveBeenCalledTimes(1);

    const pendingBlocks = requestTranslations.mock.calls[0]?.[0] as Array<{ blockId: string; sourceText: string }>;
    resolveTranslations?.(
      Object.fromEntries(pendingBlocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    await activationPromise;

    const translatedBlocks = Array.from(document.querySelectorAll("[data-bilingual-translator-owned='true']"));
    expect(translatedBlocks[0]?.getAttribute("data-bilingual-translator-state")).toBe("translated");
    expect(translatedBlocks[0]?.textContent).toContain("ZH:");
    await controller.deactivate();
  });

  it("starts translating newly visible blocks even while an earlier request is still pending", async () => {
    let visibleSettledCallback: ((elements: HTMLElement[]) => void) | undefined;
    const heading = document.querySelector("h2") as HTMLElement;
    const paragraph = document.querySelector("p") as HTMLElement;
    let resolveFirstBatch: ((value: Record<string, string>) => void) | undefined;
    let resolveSecondBatch: ((value: Record<string, string>) => void) | undefined;
    let requestCount = 0;

    const requestTranslations = vi.fn((blocks: Array<{ blockId: string; sourceText: string }>) => {
      requestCount += 1;

      if (requestCount === 1) {
        return new Promise<Record<string, string>>((resolve) => {
          resolveFirstBatch = resolve;
        });
      }

      return new Promise<Record<string, string>>((resolve) => {
        resolveSecondBatch = resolve;
      });
    });

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      isElementReadyForTranslation: (element) => element === heading,
      createObserverCoordinator: () => ({
        start(_candidates, callbacks) {
          visibleSettledCallback = callbacks.onVisibleSettled;
        },
        observeCandidates() {},
        disconnect() {}
      })
    });

    const activationPromise = controller.activate();
    await settlePromises();

    expect(requestTranslations).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(1);

    visibleSettledCallback?.([paragraph]);
    await settlePromises();

    expect(requestTranslations).toHaveBeenCalledTimes(2);
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(2);

    const firstBatchBlocks = requestTranslations.mock.calls[0]?.[0] as Array<{ blockId: string; sourceText: string }>;
    resolveFirstBatch?.(
      Object.fromEntries(firstBatchBlocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );
    const secondBatchBlocks = requestTranslations.mock.calls[1]?.[0] as Array<{ blockId: string; sourceText: string }>;
    resolveSecondBatch?.(
      Object.fromEntries(secondBatchBlocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    await activationPromise;

    const translatedBlocks = Array.from(document.querySelectorAll("[data-bilingual-translator-owned='true']"));
    expect(translatedBlocks).toHaveLength(2);
    expect(translatedBlocks.every((node) => node.textContent?.includes("ZH:"))).toBe(true);
    await controller.deactivate();
  });

  it("renders completed batches before later batches finish with forty-eight blocks per batch", async () => {
    document.body.innerHTML = `
      <main>
        ${Array.from({ length: 49 }, (_, index) => `<p>Paragraph ${index + 1} with enough content to translate well.</p>`).join("")}
      </main>
    `;

    let resolveFirstBatch: ((value: Record<string, string>) => void) | undefined;
    let resolveSecondBatch: ((value: Record<string, string>) => void) | undefined;
    let batchCallCount = 0;

    const requestTranslations = vi.fn((blocks: Array<{ blockId: string; sourceText: string }>) => {
      batchCallCount += 1;

      if (batchCallCount === 1) {
        return new Promise<Record<string, string>>((resolve) => {
          resolveFirstBatch = resolve;
        });
      }

      return new Promise<Record<string, string>>((resolve) => {
        resolveSecondBatch = resolve;
      });
    });

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: createNoopObserverCoordinator
    });

    const activationPromise = controller.activate();
    await settlePromises();

    let renderedBlocks = Array.from(document.querySelectorAll("[data-bilingual-translator-owned='true']"));
    expect(renderedBlocks).toHaveLength(49);
    expect(renderedBlocks.every((node) => node.getAttribute("data-bilingual-translator-state") === "loading")).toBe(
      true
    );

    const firstBatchBlocks = requestTranslations.mock.calls[0]?.[0] as Array<{ blockId: string; sourceText: string }>;
    resolveFirstBatch?.(
      Object.fromEntries(firstBatchBlocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    await settlePromises();

    renderedBlocks = Array.from(document.querySelectorAll("[data-bilingual-translator-owned='true']"));
    expect(renderedBlocks.filter((node) => node.getAttribute("data-bilingual-translator-state") === "translated")).toHaveLength(48);
    expect(renderedBlocks.filter((node) => node.getAttribute("data-bilingual-translator-state") === "loading")).toHaveLength(1);

    const secondBatchBlocks = requestTranslations.mock.calls[1]?.[0] as Array<{ blockId: string; sourceText: string }>;
    resolveSecondBatch?.(
      Object.fromEntries(secondBatchBlocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    await activationPromise;

    renderedBlocks = Array.from(document.querySelectorAll("[data-bilingual-translator-owned='true']"));
    expect(renderedBlocks).toHaveLength(49);
    expect(renderedBlocks.every((node) => node.textContent?.includes("ZH:"))).toBe(true);
    await controller.deactivate();
  });

  it("limits each processing cycle to three batches on very long pages", async () => {
    document.body.innerHTML = `
      <main>
        ${Array.from({ length: 180 }, (_, index) => `<p>Long page paragraph ${index + 1} with enough content to translate.</p>`).join("")}
      </main>
    `;

    const requestTranslations = vi.fn(async (blocks: Array<{ blockId: string; sourceText: string }>) =>
      Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: createNoopObserverCoordinator
    });

    await controller.activate();

    const requestedBlockCount = requestTranslations.mock.calls.reduce((count, call) => count + call[0].length, 0);
    expect(requestTranslations).toHaveBeenCalledTimes(3);
    expect(requestedBlockCount).toBe(144);
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(144);

    await controller.activate();

    const totalRequestedBlockCount = requestTranslations.mock.calls.reduce((count, call) => count + call[0].length, 0);
    expect(totalRequestedBlockCount).toBe(180);
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(180);
    await controller.deactivate();
  }, 15000);

  it("falls back to per-block retries when a batch request fails", async () => {
    const requestTranslations = vi.fn(async (blocks: Array<{ blockId: string; sourceText: string }>) => {
      if (blocks.length > 1) {
        throw new Error("Batch parse failed");
      }

      return {
        [blocks[0].blockId]: `ZH:${blocks[0].sourceText}`
      };
    });

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: createNoopObserverCoordinator
    });

    await controller.activate();

    expect(requestTranslations).toHaveBeenCalled();
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(2);
    expect(Array.from(document.querySelectorAll("[data-bilingual-translator-owned='true']")).every((node) => node.textContent?.includes("ZH:"))).toBe(true);
    await controller.deactivate();
  });

  it("does not retry failed blocks from mutation scans", async () => {
    let mutationCallback: (() => void) | undefined;
    const debugLog = vi.fn();
    const requestTranslations = vi.fn(async () => {
      throw new Error("FILE_ERROR_NO_SPACE");
    });

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      debugLog,
      createObserverCoordinator: () => ({
        start(_candidates, callbacks) {
          mutationCallback = callbacks.onMutation;
        },
        observeCandidates() {},
        disconnect() {}
      })
    });

    await controller.activate();
    const callCountAfterFailure = requestTranslations.mock.calls.length;

    expect(debugLog).toHaveBeenCalledWith(
      "block/failed",
      expect.objectContaining({ error: "FILE_ERROR_NO_SPACE" })
    );

    mutationCallback?.();
    await settlePromises();

    expect(requestTranslations).toHaveBeenCalledTimes(callCountAfterFailure);
    await controller.deactivate();
  });

  it("keeps successful translations even when one block is missing from the batch response", async () => {
    const requestTranslations = vi.fn(async (blocks: Array<{ blockId: string; sourceText: string }>) => {
      return {
        [blocks[0].blockId]: `ZH:${blocks[0].sourceText}`
      };
    });

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: createNoopObserverCoordinator
    });

    await controller.activate();

    const rendered = Array.from(document.querySelectorAll("[data-bilingual-translator-owned='true']"));
    expect(rendered).toHaveLength(1);
    expect(rendered[0]?.textContent).toContain("ZH:");
    await controller.deactivate();
  });

  it("retries failed blocks when activate is triggered again", async () => {
    let attempt = 0;
    const requestTranslations = vi.fn(async (blocks: Array<{ blockId: string; sourceText: string }>) => {
      attempt += 1;

      if (attempt <= 3) {
        throw new Error("Temporary upstream failure");
      }

      return Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]));
    });

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: createNoopObserverCoordinator
    });

    await controller.activate();
    expect(document.querySelector("[data-bilingual-translator-owned='true']")).toBeNull();
    const callCountAfterFailure = requestTranslations.mock.calls.length;

    await controller.activate();

    const rendered = Array.from(document.querySelectorAll("[data-bilingual-translator-owned='true']"));
    expect(requestTranslations.mock.calls.length).toBeGreaterThan(callCountAfterFailure);
    expect(rendered).toHaveLength(2);
    expect(rendered.every((node) => node.textContent?.includes("ZH:"))).toBe(true);
    await controller.deactivate();
  });

  it("restarts observation when activate is triggered again after a same-tab URL navigation", async () => {
    const requestTranslations = vi.fn(async (blocks: Array<{ blockId: string; sourceText: string }>) =>
      Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );
    const observedGroups: HTMLElement[][] = [];
    const visibleSettledCallbacks: Array<(elements: HTMLElement[]) => void> = [];

    window.history.replaceState({}, "", "/r/vibecoding/");
    document.body.innerHTML = `
      <main>
        <shreddit-post>
          <a slot="title">Homepage title</a>
          <div slot="text-body">Homepage preview body.</div>
        </shreddit-post>
      </main>
    `;

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      isElementReadyForTranslation: (element) => element.getAttribute("slot") === "title",
      createObserverCoordinator: () => ({
        start(candidates, callbacks) {
          observedGroups.push(candidates);
          if (callbacks.onVisibleSettled) {
            visibleSettledCallbacks.push(callbacks.onVisibleSettled);
          }
        },
        observeCandidates() {},
        disconnect() {}
      })
    });

    await controller.activate();
    expect(requestTranslations).toHaveBeenCalledTimes(1);
    expect(requestTranslations.mock.calls[0]?.[0]).toEqual([
      {
        blockId: expect.any(String),
        sourceText: "Homepage title"
      }
    ]);
    expect(observedGroups).toHaveLength(1);

    window.history.replaceState({}, "", "/r/vibecoding/comments/abc123/example-post/");
    document.body.innerHTML = `
      <main>
        <shreddit-post>
          <a slot="title">Detail title</a>
          <div slot="text-body">
            <p>First comment paragraph.</p>
            <p>Second comment paragraph.</p>
          </div>
        </shreddit-post>
      </main>
    `;

    await controller.activate();
    expect(observedGroups).toHaveLength(2);
    expect(requestTranslations).toHaveBeenCalledTimes(2);
    expect(requestTranslations.mock.calls[1]?.[0]).toEqual([
      {
        blockId: expect.any(String),
        sourceText: "Detail title"
      }
    ]);

    const detailParagraphs = Array.from(document.querySelectorAll("[slot='text-body'] p")) as HTMLElement[];
    visibleSettledCallbacks.at(-1)?.(detailParagraphs);
    await settlePromises();

    expect(requestTranslations).toHaveBeenCalledTimes(3);
    expect(requestTranslations.mock.calls[2]?.[0]).toEqual([
      {
        blockId: expect.any(String),
        sourceText: "First comment paragraph."
      },
      {
        blockId: expect.any(String),
        sourceText: "Second comment paragraph."
      }
    ]);
    expect(document.querySelectorAll("[data-bilingual-translator-owned='true']")).toHaveLength(3);
    expect(Array.from(document.querySelectorAll("[data-bilingual-translator-owned='true']")).every((node) => node.textContent?.includes("ZH:"))).toBe(
      true
    );
    await controller.deactivate();
  });

  it("discards a delayed Reddit listing translation after navigating into the post detail", async () => {
    type DeferredBatch = {
      blocks: Array<{ blockId: string; sourceText: string }>;
      resolve: (translations: Record<string, string>) => void;
    };
    const deferredBatches: DeferredBatch[] = [];
    const requestTranslations = vi.fn(
      (blocks: Array<{ blockId: string; sourceText: string }>) =>
        new Promise<Record<string, string>>((resolve) => {
          deferredBatches.push({ blocks, resolve });
        })
    );

    window.history.replaceState({}, "", "/r/codex/");
    document.body.innerHTML = `
      <main>
        <shreddit-post>
          <div slot="text-body">
            <p>The first paragraph stays mounted during navigation.</p>
            <p>The second paragraph stays mounted during navigation.</p>
          </div>
        </shreddit-post>
      </main>
    `;

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      isElementReadyForTranslation: (element) =>
        element.getAttribute("slot") === "text-body" || element.tagName === "P",
      createObserverCoordinator: createNoopObserverCoordinator
    });

    const listingActivation = controller.activate();
    await settlePromises();

    expect(deferredBatches).toHaveLength(1);
    expect(deferredBatches[0]?.blocks.map((block) => block.sourceText)).toEqual([
      "The first paragraph stays mounted during navigation.\n\nThe second paragraph stays mounted during navigation."
    ]);

    window.history.replaceState({}, "", "/r/codex/comments/abc123/example-post/");
    const detailActivation = controller.activate();
    await settlePromises();

    expect(deferredBatches).toHaveLength(2);
    expect(deferredBatches[1]?.blocks.map((block) => block.sourceText)).toEqual([
      "The first paragraph stays mounted during navigation.",
      "The second paragraph stays mounted during navigation."
    ]);

    const detailBatch = deferredBatches[1]!;
    detailBatch.resolve(
      Object.fromEntries(detailBatch.blocks.map((block) => [block.blockId, `DETAIL:${block.sourceText}`]))
    );
    await detailActivation;

    const listingBatch = deferredBatches[0]!;
    listingBatch.resolve(
      Object.fromEntries(listingBatch.blocks.map((block) => [block.blockId, `LISTING:${block.sourceText}`]))
    );
    await listingActivation;
    await settlePromises();

    const renderedTranslations = Array.from(
      document.querySelectorAll<HTMLElement>("[data-bilingual-translator-owned='true']")
    );
    expect(renderedTranslations).toHaveLength(2);
    expect(renderedTranslations.map((element) => element.textContent)).toEqual([
      "DETAIL:The first paragraph stays mounted during navigation.",
      "DETAIL:The second paragraph stays mounted during navigation."
    ]);
    expect(document.body.textContent).not.toContain("LISTING:");

    await controller.deactivate();
  });

  it("translates youtube-like lazy loaded comment replies when a thread appends them after the initial render", async () => {
    let mutationCallback: (() => void) | undefined;
    const requestTranslations = vi.fn(async (blocks) =>
      Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`]))
    );

    document.body.innerHTML = `
      <main>
        <ytd-comments>
          <ytd-comment-thread-renderer id="thread-1">
            <div id="top-comment">
              <p>Top-level comment about the release notes.</p>
            </div>
            <div id="replies"></div>
          </ytd-comment-thread-renderer>
        </ytd-comments>
      </main>
    `;

    const controller = createPageController(document, {
      requestTranslations,
      reportPageState: async () => {},
      createObserverCoordinator: () => ({
        start(_candidates, callbacks) {
          mutationCallback = callbacks.onMutation;
        },
        observeCandidates() {},
        disconnect() {}
      })
    });

    await controller.activate();

    expect(requestTranslations).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("ZH:Top-level comment about the release notes.");

    document.getElementById("replies")!.innerHTML = `
      <div class="reply">
        <p>The lazily loaded reply should be translated after mutation processing.</p>
      </div>
    `;

    mutationCallback?.();
    await settlePromises();

    expect(requestTranslations).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain(
      "ZH:The lazily loaded reply should be translated after mutation processing."
    );
    await controller.deactivate();
  });

  it("deactivates and removes injected translations", async () => {
    const controller = createPageController(document, {
      requestTranslations: async (blocks) =>
        Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`])),
      reportPageState: async () => {},
      createObserverCoordinator: createNoopObserverCoordinator
    });

    await controller.activate();
    await controller.deactivate();

    expect(document.querySelector("[data-bilingual-translator-owned='true']")).toBeNull();
  });

  it("shows a visible error when translation requests fail", async () => {
    const controller = createPageController(document, {
      requestTranslations: async () => {
        throw new Error("Missing required configuration: API key");
      },
      reportPageState: async () => {},
      createObserverCoordinator: createNoopObserverCoordinator
    });

    await controller.activate();

    const pill = document.querySelector("[data-bilingual-translator-pill='true']") as HTMLElement;
    expect(pill.dataset.state).toBe("error");
    expect(pill.textContent).toContain("Missing required configuration: API key");
    expect(document.querySelector("[data-bilingual-translator-owned='true']")).toBeNull();
  });

  it("ignores invalidated extension context errors raised while reporting page state", async () => {
    const controller = createPageController(document, {
      requestTranslations: async (blocks) =>
        Object.fromEntries(blocks.map((block) => [block.blockId, `ZH:${block.sourceText}`])),
      reportPageState: async () => {
        throw new Error("Extension context invalidated.");
      },
      createObserverCoordinator: createNoopObserverCoordinator
    });

    await expect(controller.activate()).resolves.toBeUndefined();
  });
});
