export function normalizeSourceText(sourceText: string): string {
  return sourceText.replace(/\s+/g, " ").trim();
}

export function isUnchangedTranslation(sourceText: string, translation: string): boolean {
  return normalizeSourceText(sourceText) === normalizeSourceText(translation);
}
