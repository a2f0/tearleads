import { isValidElement, useCallback, useMemo, useState } from "react";

const MAX_ELEMENT_PROP_DEPTH = 2;

function isNonNullObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function sameElementProps(
  leftProps: object,
  rightProps: object,
  depth: number,
): boolean {
  const leftEntries = Object.entries(leftProps);
  const rightEntries = Object.entries(rightProps);
  return (
    leftEntries.length === rightEntries.length &&
    leftEntries.every(
      ([key, leftValue]) =>
        Object.hasOwn(rightProps, key) &&
        sameWindowItemValue(
          leftValue,
          Object.getOwnPropertyDescriptor(rightProps, key)?.value,
          depth + 1,
        ),
    )
  );
}

// Compare registered window item fields, treating equivalent inline React
// elements (such as toolbar icons created fresh on each render) as unchanged
// when their type, key, and shallow props match.
function sameWindowItemValue(
  left: unknown,
  right: unknown,
  depth = 0,
): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (
    depth >= MAX_ELEMENT_PROP_DEPTH ||
    !isValidElement(left) ||
    !isValidElement(right)
  ) {
    return false;
  }
  if (left.type !== right.type || left.key !== right.key) {
    return false;
  }
  if (Object.is(left.props, right.props)) {
    return true;
  }
  if (!isNonNullObject(left.props) || !isNonNullObject(right.props)) {
    return false;
  }
  return sameElementProps(left.props, right.props, depth);
}

interface WindowItemRegistry<T> {
  items: ReadonlyMap<object, T>;
  registerItem: (id: object, item: T) => void;
  unregisterItem: (id: object) => void;
}

export function sameWindowItem<T extends object>(
  left: T | undefined,
  right: T,
): boolean {
  if (!left) {
    return false;
  }

  const leftEntries = Object.entries(left);
  const rightEntries = Object.entries(right);
  return (
    leftEntries.length === rightEntries.length &&
    rightEntries.every(([rightKey, rightValue]) =>
      leftEntries.some(
        ([leftKey, leftValue]) =>
          leftKey === rightKey && sameWindowItemValue(leftValue, rightValue),
      ),
    )
  );
}

export function useWindowItemRegistry<T>(
  sameItem: (left: T | undefined, right: T) => boolean,
): WindowItemRegistry<T> {
  const [items, setItems] = useState<ReadonlyMap<object, T>>(() => new Map());

  const registerItem = useCallback(
    (id: object, item: T) => {
      setItems((currentItems) => {
        if (sameItem(currentItems.get(id), item)) {
          return currentItems;
        }

        const nextItems = new Map(currentItems);
        nextItems.set(id, item);
        return nextItems;
      });
    },
    [sameItem],
  );

  const unregisterItem = useCallback((id: object) => {
    setItems((currentItems) => {
      if (!currentItems.has(id)) {
        return currentItems;
      }

      const nextItems = new Map(currentItems);
      nextItems.delete(id);
      return nextItems;
    });
  }, []);

  return useMemo(
    () => ({ items, registerItem, unregisterItem }),
    [items, registerItem, unregisterItem],
  );
}

/** Highest priority wins among registered items; null when none registered. */
export function selectHighestPriorityItem<T extends { priority: number }>(
  items: ReadonlyMap<object, T>,
): T | null {
  let selected: T | null = null;

  for (const item of items.values()) {
    if (!selected || item.priority > selected.priority) {
      selected = item;
    }
  }

  return selected;
}
