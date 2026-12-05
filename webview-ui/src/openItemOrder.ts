/** Keep captured open-tab order, putting tabs that appear later at the top. */
export function orderOpenItems<T extends { id: string }>(
  items: readonly T[],
  frozenIds: readonly string[],
): T[] {
  const positions = new Map(frozenIds.map((id, index) => [id, index]));
  const added: T[] = [];
  const captured: T[] = [];

  for (const item of items) {
    if (positions.has(item.id)) captured.push(item);
    else added.push(item);
  }

  captured.sort((a, b) => {
    const aPosition = positions.get(a.id);
    const bPosition = positions.get(b.id);
    if (aPosition === undefined || bPosition === undefined) return 0;
    return aPosition - bPosition;
  });
  return [...added, ...captured];
}
