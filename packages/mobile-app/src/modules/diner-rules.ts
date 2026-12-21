/**
 * 食用者忌口规则（与上游 `app/server/src/shared/diner-rules.ts` 同源）。
 *
 * 只放纯函数：不访问数据库、不依赖 Local API。Google2 适配器在候选筛选时
 * 内联过同样的拆分逻辑，端侧业务模块与适配器共享这里即可保持口径一致。
 */

/** 按顿号 / 半角与全角逗号 / 分号 / 空白拆分词条，统一小写并去掉空项。 */
export function tokens(value: string | null | undefined): string[] {
  return value
    ? value
        .split(/[、,，;；\s]+/)
        .map((token) => token.trim().toLocaleLowerCase())
        .filter(Boolean)
    : [];
}

/** `haystack` 是否命中任一 `words`（调用方需保证 `words` 已小写，`tokens` 的输出满足）。 */
export function forbidden(haystack: string, words: readonly string[]): boolean {
  const lower = haystack.toLocaleLowerCase();
  return words.some((word) => lower.includes(word));
}

export interface DinerRestrictionTexts {
  readonly tabooText?: string | null;
  readonly allergyText?: string | null;
  readonly dislikesText?: string | null;
}

/**
 * 合并忌口 / 过敏 / 不喜欢词条，供候选筛选使用。
 *
 * 上游 `loadForbiddenWords` 只取 `active: true` 的食用者；调用方负责过滤，
 * 这里保持纯函数形态，避免把查询条件藏进规则层。
 */
export function forbiddenWordsOf(diners: readonly DinerRestrictionTexts[]): string[] {
  return diners.flatMap((diner) => [
    ...tokens(diner.allergyText),
    ...tokens(diner.tabooText),
    ...tokens(diner.dislikesText),
  ]);
}

export interface DinerRestrictionTarget {
  /** 精确命中词集合（如菜谱标签、店铺标签、过敏原标签）。 */
  readonly tags?: readonly (string | null | undefined)[];
  /** 单向子串匹配字段（仅允许 field.includes(word)，严禁反向 word.includes(field) 误伤单字食材）。 */
  readonly fields?: readonly (string | null | undefined)[];
}

/**
 * v3.0 饭友忌口全字段单向匹配：
 * - `tags` 按词条精确匹配；
 * - `fields` 逐字段单向包含（`field.includes(word)`），不拼接跨字段伪词且绝不反向匹配。
 */
export function matchesDinerRestrictions(
  target: DinerRestrictionTarget,
  words: readonly string[],
): boolean {
  if (!words.length) return false;
  const normalizedWords = words.map((word) => word.trim().toLocaleLowerCase()).filter(Boolean);
  if (!normalizedWords.length) return false;

  if (target.tags?.length) {
    const tagSet = new Set<string>();
    for (const tag of target.tags) {
      for (const token of tokens(tag)) tagSet.add(token);
    }
    if (normalizedWords.some((word) => tagSet.has(word))) return true;
  }

  if (target.fields?.length) {
    for (const field of target.fields) {
      if (!field) continue;
      const lower = field.trim().toLocaleLowerCase();
      if (!lower) continue;
      if (normalizedWords.some((word) => lower.includes(word))) return true;
    }
  }
  return false;
}
