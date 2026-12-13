/** 编号从 1 开始，位置由实际发送的图片数组决定，不按正文出现次数计数。 */
export function imagePromptReferenceLabel(modelAlias: string | undefined, index: number): string {
  const model = modelAlias?.trim() ?? '';
  if (/(?:^|[^a-z0-9])seedream(?=$|[^a-z])/i.test(model)) return `图${index}`;
  if (/(?:^|[^a-z0-9])seedance(?=$|[^a-z])/i.test(model)) return `图 ${index}`;
  // GPT Image 和 Gemini（含 Nano Banana）均采用按输入位置指代的自然语言。
  return `Image ${index}`;
}
