import { BlockStateStore } from "./blockStateStore";
import { collectCandidateBlocks } from "./candidateDetector";
import { createObserverCoordinator } from "./observerCoordinator";
import {
  removeRenderedTranslationBlock,
  removeRenderedTranslations,
  renderTranslationBelow,
  renderTranslationLoadingBelow
} from "./translationRenderer";
import { ensureStatusPill, updateStatusPill } from "./statusPill";
import { isExtensionContextInvalidatedError } from "./runtimeMessaging";
import { normalizeText } from "./core/textUtils";
import { isUnchangedTranslation } from "../shared/textNormalizer";

type ObserverCoordinatorLike = {
  start(
    candidates: HTMLElement[],
    callbacks: {
      onVisible: (elements: HTMLElement[]) => void;
      onVisibleSettled?: (elements: HTMLElement[]) => void;
      onMutation: () => void;
    }
  ): void;
  observeCandidates(candidates: HTMLElement[]): void;
  disconnect(): void;
};

type PageControllerDependencies = {
  requestTranslations: (blocks: Array<{ blockId: string; sourceText: string }>) => Promise<Record<string, string>>;
  reportPageState: (state: {
    enabled: boolean;
    translatedBlockCount: number;
    pendingRequestCount: number;
  }) => Promise<void>;
  createObserverCoordinator?: (doc: Document) => ObserverCoordinatorLike;
  isElementReadyForTranslation?: (element: HTMLElement) => boolean;
  debugLog?: (event: string, detail?: Record<string, unknown>) => void;
};

const TRANSLATION_BATCH_SIZE = 48;
const MAX_CONCURRENT_BATCHES = 3;
const MAX_CANDIDATES_PER_PROCESS_CYCLE = TRANSLATION_BATCH_SIZE * 3;

type CandidateBlock = ReturnType<typeof collectCandidateBlocks>[number];
type QueuedBatch = {
  candidates: CandidateBlock[];
  generation: number;
  resolve: () => void;
};
type ProcessCandidatesOptions = {
  allowRequests?: boolean;
};

function normalizeSourceText(text: string) {
  return normalizeText(text);
}

function isSamePagePath(url1: string, url2: string): boolean {
  try {
    const u1 = new URL(url1);
    const u2 = new URL(url2);
    return u1.origin === u2.origin && u1.pathname === u2.pathname;
  } catch {
    return url1 === url2;
  }
}

function getCandidateSignature(candidate: { element: HTMLElement; sourceText: string }) {
  const slotName = candidate.element.getAttribute("slot") ?? "";
  return `${candidate.element.tagName}|${slotName}|${normalizeSourceText(candidate.sourceText)}`;
}

function getCandidateMemoryKey(candidate: { element: HTMLElement; sourceText: string; rehydrateKey?: string }) {
  return candidate.rehydrateKey ?? getCandidateSignature(candidate);
}

async function safeReportPageState(
  dependencies: PageControllerDependencies,
  state: {
    enabled: boolean;
    translatedBlockCount: number;
    pendingRequestCount: number;
  }
) {
  try {
    await dependencies.reportPageState(state);
  } catch (error) {
    if (isExtensionContextInvalidatedError(error)) {
      return;
    }

    throw error;
  }
}

function isElementNearViewport(element: HTMLElement) {
  const rect = element.getBoundingClientRect();
  const viewportHeight = element.ownerDocument.defaultView?.innerHeight ?? 0;
  const preloadMargin = 200;
  return rect.bottom >= -preloadMargin && rect.top <= viewportHeight + preloadMargin;
}

function chunkBlocks<T>(items: T[], chunkSize: number) {
  const chunks: T[][] = [];

  for (let index = 0; index < items.length; index += chunkSize) {
    chunks.push(items.slice(index, index + chunkSize));
  }

  return chunks;
}

async function requestBatchRobust(
  dependencies: PageControllerDependencies,
  blocks: Array<{ blockId: string; sourceText: string }>
) {
  const translations: Record<string, string> = {};
  const failedBlockIds = new Set<string>();
  let lastError: Error | null = null;

  try {
    const batchTranslations = await dependencies.requestTranslations(blocks);

    for (const block of blocks) {
      const translationText = batchTranslations[block.blockId];
      if (translationText) {
        translations[block.blockId] = translationText;
      } else {
        failedBlockIds.add(block.blockId);
      }
    }
  } catch (error) {
    lastError = error instanceof Error ? error : new Error("Translation request failed.");

    for (const block of blocks) {
      try {
        const singleTranslation = await dependencies.requestTranslations([block]);
        const translationText = singleTranslation[block.blockId];
        if (translationText) {
          translations[block.blockId] = translationText;
        } else {
          failedBlockIds.add(block.blockId);
        }
      } catch (singleError) {
        lastError = singleError instanceof Error ? singleError : new Error("Translation request failed.");
        failedBlockIds.add(block.blockId);
      }
    }
  }

  return {
    translations,
    failedBlockIds,
    lastError
  };
}

export function createPageController(doc: Document, dependencies: PageControllerDependencies) {
  const stateStore = new BlockStateStore();
  const statusPill = ensureStatusPill(doc);
  const observerCoordinator = (dependencies.createObserverCoordinator ?? createObserverCoordinator)(doc);
  const isElementReadyForTranslation = dependencies.isElementReadyForTranslation ?? isElementNearViewport;
  const debugLog = dependencies.debugLog ?? (() => {});
  let active = false;
  let translatedBlockCount = 0;
  let pendingBlockCount = 0;
  let inFlightBatchCount = 0;
  let lastError: Error | null = null;
  const failedBlockIds = new Set<string>();
  const queuedBatches: QueuedBatch[] = [];
  const translationMemory = new Map<string, string>();
  const renderedMemoryBlockIds = new Map<string, string>();
  const blockSourceSignatures = new Map<string, string>();
  const inFlightSignatures = new Set<string>();
  let activePageHref = doc.location?.href ?? "";
  let lifecycleGeneration = 0;

  function cancelQueuedBatches() {
    while (queuedBatches.length > 0) {
      queuedBatches.shift()?.resolve();
    }
  }

  function setCandidateState(candidate: CandidateBlock, state: "queued" | "pending" | "translated" | "failed" | "skipped") {
    blockSourceSignatures.set(candidate.blockId, getCandidateMemoryKey(candidate));
    stateStore.set(candidate.blockId, state);
  }

  function clearCandidateState(blockId: string) {
    const previousSignature = blockSourceSignatures.get(blockId);
    if (previousSignature) {
      inFlightSignatures.delete(previousSignature);
    }

    blockSourceSignatures.delete(blockId);
    stateStore.delete(blockId);
  }

  function resetFailedCandidates() {
    if (failedBlockIds.size === 0) {
      return;
    }

    for (const blockId of failedBlockIds) {
      clearCandidateState(blockId);
    }

    failedBlockIds.clear();
    lastError = null;
  }

  function removeStaleRenderedTranslationForMemoryKey(candidate: CandidateBlock) {
    const memoryKey = getCandidateMemoryKey(candidate);

    if (candidate.renderHint?.preserveExistingRenderedCopies) {
      renderedMemoryBlockIds.set(memoryKey, candidate.blockId);
      return;
    }

    const renderedBlockId = renderedMemoryBlockIds.get(memoryKey);

    if (renderedBlockId && renderedBlockId !== candidate.blockId) {
      removeRenderedTranslationBlock(doc, renderedBlockId);
    }

    renderedMemoryBlockIds.set(memoryKey, candidate.blockId);
  }

  function hasRenderedTranslationBlock(blockId: string) {
    return (
      doc.querySelector(`[data-bilingual-translator-owned='true'][data-bilingual-translator-block-id='${blockId}']`) !== null ||
      doc.querySelector(`[data-bilingual-translator-inline='true'][data-bilingual-translator-inline-block-id='${blockId}']`) !== null
    );
  }

  function isCandidateSatisfied(candidate: CandidateBlock) {
    const currentState = stateStore.get(candidate.blockId);

    if (!currentState) {
      return false;
    }

    const currentSignature = getCandidateMemoryKey(candidate);
    const previousSignature = blockSourceSignatures.get(candidate.blockId);

    if (previousSignature && previousSignature !== currentSignature) {
      removeRenderedTranslationBlock(doc, candidate.blockId);
      renderedMemoryBlockIds.delete(previousSignature);
      failedBlockIds.delete(candidate.blockId);
      clearCandidateState(candidate.blockId);
      debugLog("candidate/source-changed", {
        blockId: candidate.blockId,
        previousSignature,
        currentSignature,
        sourceText: candidate.sourceText
      });
      return false;
    }

    if (currentState === "queued" || currentState === "pending") {
      return true;
    }

    if (currentState === "translated") {
      return hasRenderedTranslationBlock(candidate.blockId);
    }

    if (currentState === "failed" || currentState === "skipped") {
      return true;
    }

    return false;
  }

  async function syncPageState() {
    updateStatusPill(
      statusPill,
      failedBlockIds.size > 0
        ? {
            state: "error",
            translatedBlockCount,
            failedBlockCount: failedBlockIds.size,
            errorMessage: lastError?.message
          }
        : pendingBlockCount > 0
          ? {
              state: "translating",
              translatedBlockCount
            }
          : {
              state: active ? "translated" : "idle",
              translatedBlockCount
            }
    );

    await safeReportPageState(dependencies, {
      enabled: active,
      translatedBlockCount,
      pendingRequestCount: pendingBlockCount
    });
  }

  function getEligibleCandidates(targetElements?: HTMLElement[]) {
    const targetSet = targetElements ? new Set(targetElements) : null;

    return collectCandidateBlocks(doc).filter((candidate) => {
      if (isCandidateSatisfied(candidate)) {
        return false;
      }

      if (targetSet && !targetSet.has(candidate.element)) {
        return false;
      }

      if (!targetSet && !isElementReadyForTranslation(candidate.element)) {
        return false;
      }

      return true;
    });
  }

  async function processBatch(batch: CandidateBlock[], generation: number) {
    if (!active || generation !== lifecycleGeneration) {
      return;
    }

    debugLog("batch/request", {
      batchSize: batch.length,
      blockIds: batch.map((candidate) => candidate.blockId)
    });
    const batchResult = await requestBatchRobust(
      dependencies,
      batch.map((candidate) => ({
        blockId: candidate.blockId,
        sourceText: candidate.sourceText
      }))
    );

    if (!active || generation !== lifecycleGeneration) {
      debugLog("batch/discarded-stale", {
        batchSize: batch.length,
        blockIds: batch.map((candidate) => candidate.blockId)
      });
      return;
    }

    lastError = batchResult.lastError ?? lastError;

    for (const candidate of batch) {
      const translationText = batchResult.translations[candidate.blockId];
      pendingBlockCount = Math.max(0, pendingBlockCount - 1);

      if (!translationText) {
        setCandidateState(candidate, "failed");
        removeRenderedTranslationBlock(doc, candidate.blockId);
        failedBlockIds.add(candidate.blockId);
        inFlightSignatures.delete(getCandidateMemoryKey(candidate));
        debugLog("block/failed", {
          blockId: candidate.blockId,
          signature: getCandidateMemoryKey(candidate),
          sourceText: candidate.sourceText,
          ...(batchResult.lastError ? { error: batchResult.lastError.message } : {})
        });
        continue;
      }

      if (isUnchangedTranslation(candidate.sourceText, translationText)) {
        removeRenderedTranslationBlock(doc, candidate.blockId);
        translationMemory.set(getCandidateMemoryKey(candidate), translationText);
        inFlightSignatures.delete(getCandidateMemoryKey(candidate));
        failedBlockIds.delete(candidate.blockId);
        setCandidateState(candidate, "skipped");
        debugLog("block/skipped-same-text", { blockId: candidate.blockId });
        continue;
      }

      removeStaleRenderedTranslationForMemoryKey(candidate);
      renderTranslationBelow(candidate.element, {
        blockId: candidate.blockId,
        translationText,
        sourceText: candidate.sourceText,
        anchorElement: candidate.renderHint?.anchorElement,
        expansionRoot: candidate.renderHint?.expansionRoot,
        skipVirtualizedLayoutAdjustment: candidate.renderHint?.skipVirtualizedLayoutAdjustment,
        renderAsSourceInline: candidate.renderHint?.renderAsSourceInline
      });
      translationMemory.set(getCandidateMemoryKey(candidate), translationText);
      inFlightSignatures.delete(getCandidateMemoryKey(candidate));
      failedBlockIds.delete(candidate.blockId);
      setCandidateState(candidate, "translated");
      translatedBlockCount += 1;
      debugLog("block/translated", {
        blockId: candidate.blockId,
        signature: getCandidateMemoryKey(candidate),
        sourceText: candidate.sourceText,
        translationText
      });
    }

    await syncPageState();
  }

  function drainQueuedBatches() {
    while (active && inFlightBatchCount < MAX_CONCURRENT_BATCHES && queuedBatches.length > 0) {
      const nextBatch = queuedBatches.shift();
      if (!nextBatch) {
        return;
      }

      if (nextBatch.generation !== lifecycleGeneration) {
        nextBatch.resolve();
        continue;
      }

      inFlightBatchCount += 1;
      void processBatch(nextBatch.candidates, nextBatch.generation)
        .finally(() => {
          if (nextBatch.generation === lifecycleGeneration) {
            inFlightBatchCount = Math.max(0, inFlightBatchCount - 1);
          }
          nextBatch.resolve();
          if (nextBatch.generation === lifecycleGeneration) {
            drainQueuedBatches();
          }
        });
    }
  }

  async function processCandidates(targetElements?: HTMLElement[], options: ProcessCandidatesOptions = {}) {
    const generation = lifecycleGeneration;
    const allowRequests = options.allowRequests ?? true;
    const eligibleCandidates = getEligibleCandidates(targetElements);
    const candidates = eligibleCandidates.slice(0, MAX_CANDIDATES_PER_PROCESS_CYCLE);
    debugLog("candidates/collected", {
      requestedTargetCount: targetElements?.length ?? 0,
      eligibleCount: eligibleCandidates.length,
      selectedCount: candidates.length,
      blockIds: candidates.map((candidate) => candidate.blockId)
    });

    if (candidates.length === 0) {
      await syncPageState();
      return;
    }

    const candidatesNeedingRequests: CandidateBlock[] = [];

    for (const candidate of candidates) {
      const cachedTranslation = translationMemory.get(getCandidateMemoryKey(candidate));
      if (!cachedTranslation) {
        if (!allowRequests) {
          debugLog("candidate/skipped-request-until-scroll-settles", {
            blockId: candidate.blockId,
            signature: getCandidateMemoryKey(candidate),
            sourceText: candidate.sourceText
          });
          continue;
        }

        if (inFlightSignatures.has(getCandidateMemoryKey(candidate))) {
          debugLog("candidate/skipped-inflight-duplicate", {
            blockId: candidate.blockId,
            signature: getCandidateMemoryKey(candidate),
            sourceText: candidate.sourceText
          });
          continue;
        }

        inFlightSignatures.add(getCandidateMemoryKey(candidate));
        candidatesNeedingRequests.push(candidate);
        debugLog("candidate/queued", {
          blockId: candidate.blockId,
          signature: getCandidateMemoryKey(candidate),
          sourceText: candidate.sourceText
        });
        continue;
      }

      if (isUnchangedTranslation(candidate.sourceText, cachedTranslation)) {
        setCandidateState(candidate, "skipped");
        continue;
      }

      removeStaleRenderedTranslationForMemoryKey(candidate);
      renderTranslationBelow(candidate.element, {
        blockId: candidate.blockId,
        translationText: cachedTranslation,
        sourceText: candidate.sourceText,
        anchorElement: candidate.renderHint?.anchorElement,
        expansionRoot: candidate.renderHint?.expansionRoot,
        skipVirtualizedLayoutAdjustment: candidate.renderHint?.skipVirtualizedLayoutAdjustment,
        renderAsSourceInline: candidate.renderHint?.renderAsSourceInline
      });
      setCandidateState(candidate, "translated");
      debugLog("candidate/rehydrated-from-memory", {
        blockId: candidate.blockId,
        signature: getCandidateMemoryKey(candidate),
        sourceText: candidate.sourceText
      });
    }

    if (candidatesNeedingRequests.length === 0) {
      await syncPageState();
      return;
    }

    observerCoordinator.observeCandidates(candidatesNeedingRequests.map((candidate) => candidate.element));
    const batchPromises = chunkBlocks(candidatesNeedingRequests, TRANSLATION_BATCH_SIZE).map((candidateBatch) => {
      candidateBatch.forEach((candidate) => {
        setCandidateState(candidate, "pending");
        if (!candidate.renderHint?.skipLoadingPlaceholder) {
          renderTranslationLoadingBelow(candidate.element, {
            blockId: candidate.blockId,
            anchorElement: candidate.renderHint?.anchorElement,
            expansionRoot: candidate.renderHint?.expansionRoot,
            skipVirtualizedLayoutAdjustment: candidate.renderHint?.skipVirtualizedLayoutAdjustment,
            renderAsSourceInline: candidate.renderHint?.renderAsSourceInline
          });
        }
      });
      pendingBlockCount += candidateBatch.length;

      let resolveBatch = () => {};
      const batchPromise = new Promise<void>((resolve) => {
        resolveBatch = resolve;
      });
      queuedBatches.push({
        candidates: candidateBatch,
        generation,
        resolve: resolveBatch
      });

      return batchPromise;
    });

    await syncPageState();
    if (!active || generation !== lifecycleGeneration) {
      return;
    }
    drainQueuedBatches();

    await Promise.all(batchPromises);
  }

  function resetPageStateForNavigation() {
    lifecycleGeneration += 1;
    translatedBlockCount = 0;
    pendingBlockCount = 0;
    inFlightBatchCount = 0;
    lastError = null;
    failedBlockIds.clear();
    cancelQueuedBatches();
    translationMemory.clear();
    renderedMemoryBlockIds.clear();
    blockSourceSignatures.clear();
    inFlightSignatures.clear();
    observerCoordinator.disconnect();
    removeRenderedTranslations(doc);
    stateStore.clear();
    updateStatusPill(statusPill, { state: "idle", translatedBlockCount: 0 });
  }

  async function handleSpaNavigation(nextHref: string) {
    resetPageStateForNavigation();
    activePageHref = nextHref;
    active = true;

    await safeReportPageState(dependencies, {
      enabled: true,
      translatedBlockCount: 0,
      pendingRequestCount: 0
    });

    const initialCandidates = collectCandidateBlocks(doc);
    observerCoordinator.start(
      initialCandidates.map((candidate) => candidate.element),
      {
        onVisible: (elements) => {
          void processCandidates(elements, { allowRequests: false });
        },
        onVisibleSettled: (elements) => {
          void processCandidates(elements);
        },
        onMutation: () => {
          const currentHref = doc.location?.href ?? "";
          if (active && !isSamePagePath(activePageHref, currentHref)) {
            void handleSpaNavigation(currentHref);
            return;
          }
          const nextCandidates = collectCandidateBlocks(doc)
            .filter((candidate) => !isCandidateSatisfied(candidate))
            .map((candidate) => candidate.element);
          observerCoordinator.observeCandidates(nextCandidates);
          const readyElements = nextCandidates.filter((element) => isElementReadyForTranslation(element));
          if (readyElements.length > 0) {
            void processCandidates(readyElements);
          }
        }
      }
    );

    await processCandidates(
      initialCandidates
        .map((candidate) => candidate.element)
        .filter((element) => isElementReadyForTranslation(element))
    );
  }

  return {
    isActive() {
      return active;
    },

    async activate() {
      const nextPageHref = doc.location?.href ?? "";
      if (active && !isSamePagePath(activePageHref, nextPageHref)) {
        resetPageStateForNavigation();
        activePageHref = nextPageHref;
        active = false;
      }

      if (!active) {
        active = true;
        activePageHref = nextPageHref;
        await safeReportPageState(dependencies, {
          enabled: true,
          translatedBlockCount,
          pendingRequestCount: 0
        });

        const initialCandidates = collectCandidateBlocks(doc);
        observerCoordinator.start(
          initialCandidates.map((candidate) => candidate.element),
          {
            onVisible: (elements) => {
              void processCandidates(elements, { allowRequests: false });
            },
            onVisibleSettled: (elements) => {
              void processCandidates(elements);
            },
            onMutation: () => {
              const currentHref = doc.location?.href ?? "";
              if (active && !isSamePagePath(activePageHref, currentHref)) {
                void handleSpaNavigation(currentHref);
                return;
              }
              const nextCandidates = collectCandidateBlocks(doc)
                .filter((candidate) => !isCandidateSatisfied(candidate))
                .map((candidate) => candidate.element);
              observerCoordinator.observeCandidates(nextCandidates);
              const readyElements = nextCandidates.filter((element) => isElementReadyForTranslation(element));
              if (readyElements.length > 0) {
                void processCandidates(readyElements);
              }
            }
          }
        );

        await processCandidates(
          initialCandidates
            .map((candidate) => candidate.element)
            .filter((element) => isElementReadyForTranslation(element))
        );
        return;
      }

      resetFailedCandidates();
      await processCandidates();
    },

    async rescan() {
      if (!active) {
        return;
      }

      resetFailedCandidates();
      const nextCandidates = collectCandidateBlocks(doc)
        .filter((candidate) => !isCandidateSatisfied(candidate))
        .map((candidate) => candidate.element);
      observerCoordinator.observeCandidates(nextCandidates);
      await processCandidates();
    },

    async deactivate() {
      active = false;
      lifecycleGeneration += 1;
      activePageHref = doc.location?.href ?? "";
      translatedBlockCount = 0;
      pendingBlockCount = 0;
      inFlightBatchCount = 0;
      lastError = null;
      failedBlockIds.clear();
      cancelQueuedBatches();
      translationMemory.clear();
      renderedMemoryBlockIds.clear();
      blockSourceSignatures.clear();
      inFlightSignatures.clear();
      observerCoordinator.disconnect();
      removeRenderedTranslations(doc);
      stateStore.clear();
      updateStatusPill(statusPill, { state: "idle", translatedBlockCount: 0 });
      await safeReportPageState(dependencies, {
        enabled: false,
        translatedBlockCount,
        pendingRequestCount: 0
      });
    }
  };
}
