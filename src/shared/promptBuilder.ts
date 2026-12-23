export type TranslationPromptBlock = {
  blockId: string;
  sourceText: string;
};

import { getTargetLanguagePromptLabel, type TargetLanguageCode } from "./config";

export function buildTranslationSystemPrompt(targetLanguageLabel: string): string {
  return `You are a translation engine. Detect the source language of each block automatically. Translate it to ${targetLanguageLabel} only if translation is needed. If it is already in the target language, return the exact original sourceText unchanged, without paraphrasing or reformatting. Treat Simplified and Traditional Chinese as distinct target scripts. Return a strict JSON object mapping each blockId to its resulting string.`;
}

export function buildTranslationMessages(blocks: TranslationPromptBlock[], targetLanguage: TargetLanguageCode) {
  const targetLanguageLabel = getTargetLanguagePromptLabel(targetLanguage);

  return [
    {
      role: "system",
      content: buildTranslationSystemPrompt(targetLanguageLabel)
    },
    {
      role: "user",
      content: JSON.stringify(
        {
          task: `Translate the following content blocks into ${targetLanguageLabel}.`,
          blocks
        },
        null,
        2
      )
    }
  ];
}
