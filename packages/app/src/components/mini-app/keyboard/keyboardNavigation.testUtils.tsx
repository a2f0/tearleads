import { type ReactNode, useState } from "react";
import type { KeyboardRovingItemProps } from "./keyboardCompositeState";
import { useKeyboardGridNavigation } from "./useKeyboardGridNavigation";
import { useKeyboardListNavigation } from "./useKeyboardListNavigation";

export interface DemoKeyboardItem {
  disabled?: boolean;
  id: string;
  label: string;
}

export function makeDemoKeyboardItems(
  count: number,
  idPrefix: string,
  labelPrefix: string,
  disabledIndex?: number,
): ReadonlyArray<DemoKeyboardItem> {
  return Array.from({ length: count }, (_, index) => ({
    ...(disabledIndex === index ? { disabled: true } : {}),
    id: `${idPrefix}-${index}`,
    label: `${labelPrefix} ${index}`,
  }));
}

export function KeyboardItemButtons(props: {
  getItemProps: (binding: {
    index: number;
    key: string;
    onActivate?: () => void;
  }) => KeyboardRovingItemProps;
  items: ReadonlyArray<DemoKeyboardItem>;
  offset?: number;
  onActivate?: ((id: string) => void) | undefined;
  onContextMenu?: ((id: string) => void) | undefined;
}) {
  const { getItemProps, items, offset = 0, onActivate, onContextMenu } = props;
  return (
    <>
      {items.map((item, localIndex) => (
        <button
          {...(item.disabled
            ? undefined
            : getItemProps({
                index: offset + localIndex,
                key: item.id,
                ...(onActivate
                  ? { onActivate: () => onActivate(item.id) }
                  : {}),
              }))}
          disabled={item.disabled}
          key={item.id}
          onContextMenu={
            onContextMenu
              ? (event) => {
                  event.preventDefault();
                  onContextMenu(item.id);
                }
              : undefined
          }
          type="button"
        >
          {item.label}
        </button>
      ))}
    </>
  );
}

interface VirtualHarnessSharedProps {
  allItems: ReadonlyArray<DemoKeyboardItem>;
  checkDisabled?: boolean;
  frameHeight: string;
  loadHeadLabel?: string;
  loadTailLabel: string;
  outsideLabel?: string;
  pageSize: number;
  rowHeight: number;
  tailOffset: number;
}

function VirtualWindowChrome(props: {
  children: ReactNode;
  frameHeight: string;
  loadHeadLabel?: string | undefined;
  loadTailLabel: string;
  onLoadHead: () => void;
  onLoadTail: () => void;
  outsideLabel?: string | undefined;
  setFrame: (node: HTMLDivElement | null) => void;
}) {
  return (
    <div>
      {props.outsideLabel ? (
        <button type="button">{props.outsideLabel}</button>
      ) : null}
      <button onClick={props.onLoadTail} type="button">
        {props.loadTailLabel}
      </button>
      {props.loadHeadLabel ? (
        <button onClick={props.onLoadHead} type="button">
          {props.loadHeadLabel}
        </button>
      ) : null}
      <div
        ref={props.setFrame}
        style={{ height: props.frameHeight, overflow: "auto" }}
      >
        {props.children}
      </div>
    </div>
  );
}

export function VirtualListTestHarness(
  props: VirtualHarnessSharedProps & {
    renderBody?: (params: {
      containerProps: ReturnType<
        typeof useKeyboardListNavigation<DemoKeyboardItem>
      >["containerProps"];
      getItemProps: ReturnType<
        typeof useKeyboardListNavigation<DemoKeyboardItem>
      >["getItemProps"];
      offset: number;
      setContainerNode: (node: HTMLElement | null) => void;
      windowItems: ReadonlyArray<DemoKeyboardItem>;
    }) => ReactNode;
  },
) {
  const [offset, setOffset] = useState(0);
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const windowItems = props.allItems.slice(offset, offset + props.pageSize);
  const keyboard = useKeyboardListNavigation({
    ...(props.checkDisabled
      ? { canFocusItem: (item: DemoKeyboardItem) => !item.disabled }
      : {}),
    frame,
    getItemKey: (item) => item.id,
    items: windowItems,
    offset,
    rowHeight: props.rowHeight,
    totalCount: props.allItems.length,
  });

  return (
    <VirtualWindowChrome
      frameHeight={props.frameHeight}
      loadHeadLabel={props.loadHeadLabel}
      loadTailLabel={props.loadTailLabel}
      onLoadHead={() => setOffset(0)}
      onLoadTail={() => setOffset(props.tailOffset)}
      outsideLabel={props.outsideLabel}
      setFrame={setFrame}
    >
      {props.renderBody ? (
        props.renderBody({
          containerProps: keyboard.containerProps,
          getItemProps: keyboard.getItemProps,
          offset,
          setContainerNode: keyboard.setContainerNode,
          windowItems,
        })
      ) : (
        <div {...keyboard.containerProps} ref={keyboard.setContainerNode}>
          <KeyboardItemButtons
            getItemProps={keyboard.getItemProps}
            items={windowItems}
            offset={offset}
          />
        </div>
      )}
    </VirtualWindowChrome>
  );
}

export function VirtualGridTestHarness(
  props: VirtualHarnessSharedProps & { columns: number },
) {
  const [offset, setOffset] = useState(0);
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const windowItems = props.allItems.slice(offset, offset + props.pageSize);
  const keyboard = useKeyboardGridNavigation({
    ...(props.checkDisabled
      ? { canFocusItem: (item: DemoKeyboardItem) => !item.disabled }
      : {}),
    columns: props.columns,
    frame,
    getItemKey: (item) => item.id,
    items: windowItems,
    offset,
    rowHeight: props.rowHeight,
    totalCount: props.allItems.length,
  });

  return (
    <VirtualWindowChrome
      frameHeight={props.frameHeight}
      loadHeadLabel={props.loadHeadLabel}
      loadTailLabel={props.loadTailLabel}
      onLoadHead={() => setOffset(0)}
      onLoadTail={() => setOffset(props.tailOffset)}
      outsideLabel={props.outsideLabel}
      setFrame={setFrame}
    >
      <div {...keyboard.containerProps} ref={keyboard.setContainerNode}>
        <KeyboardItemButtons
          getItemProps={keyboard.getItemProps}
          items={windowItems}
          offset={offset}
        />
      </div>
    </VirtualWindowChrome>
  );
}
