"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { MediaAsset } from "@/types/assets";

export interface SelectionRect {
	left: number;
	top: number;
	width: number;
	height: number;
}

const DRAG_THRESHOLD_PX = 5;

function rectsIntersect(a: DOMRect, b: SelectionRect): boolean {
	const bRight = b.left + b.width;
	const bBottom = b.top + b.height;
	return !(
		a.right < b.left ||
		a.left > bRight ||
		a.bottom < b.top ||
		a.top > bBottom
	);
}

/**
 * Manages multi-selection (click, Ctrl/Cmd+click, Shift+click, and marquee
 * drag-box selection) for the media assets list.
 * Kept in a dedicated hook to minimize merge conflicts with upstream updates.
 */
export function useMediaSelection({ items }: { items: MediaAsset[] }) {
	const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
	const [selectionRect, setSelectionRect] = useState<SelectionRect | null>(null);

	const itemElementsRef = useRef<Map<string, HTMLElement>>(new Map());
	const lastClickedIdRef = useRef<string | null>(null);
	const itemsRef = useRef(items);
	itemsRef.current = items;

	// Prune selected IDs that are no longer in the visible items list
	useEffect(() => {
		const validIds = new Set(items.map((i) => i.id));
		setSelectedIds((prev) => {
			let changed = false;
			const next = new Set<string>();
			for (const id of prev) {
				if (validIds.has(id)) {
					next.add(id);
				} else {
					changed = true;
				}
			}
			return changed ? next : prev;
		});
	}, [items]);

	// Clear selection on Escape
	useEffect(() => {
		if (selectedIds.size === 0) return;
		const handleKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				setSelectedIds(new Set());
			}
		};
		window.addEventListener("keydown", handleKeyDown);
		return () => window.removeEventListener("keydown", handleKeyDown);
	}, [selectedIds.size]);

	const registerItemElement = useCallback(
		(id: string, element: HTMLElement | null) => {
			if (element) {
				itemElementsRef.current.set(id, element);
			} else {
				itemElementsRef.current.delete(id);
			}
		},
		[],
	);

	const clearSelection = useCallback(() => {
		setSelectedIds(new Set());
		lastClickedIdRef.current = null;
	}, []);

	const selectAll = useCallback(() => {
		setSelectedIds(new Set(itemsRef.current.map((i) => i.id)));
	}, []);

	const handleItemClick = useCallback(
		(id: string, event: React.MouseEvent) => {
			// Ignore clicks originating from interactive controls inside the card (e.g. + button, label input)
			const target = event.target as HTMLElement | null;
			if (target?.closest("button, input, textarea, [role='menuitem']")) {
				return;
			}

			event.stopPropagation();

			if (event.shiftKey && lastClickedIdRef.current) {
				const list = itemsRef.current;
				const startIdx = list.findIndex((i) => i.id === lastClickedIdRef.current);
				const endIdx = list.findIndex((i) => i.id === id);
				if (startIdx !== -1 && endIdx !== -1) {
					const [from, to] =
						startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
					setSelectedIds((prev) => {
						const next = event.ctrlKey || event.metaKey ? new Set(prev) : new Set<string>();
						for (let idx = from; idx <= to; idx += 1) {
							next.add(list[idx].id);
						}
						return next;
					});
					return;
				}
			}

			if (event.ctrlKey || event.metaKey) {
				setSelectedIds((prev) => {
					const next = new Set(prev);
					if (next.has(id)) {
						next.delete(id);
					} else {
						next.add(id);
					}
					return next;
				});
				lastClickedIdRef.current = id;
				return;
			}

			setSelectedIds(new Set([id]));
			lastClickedIdRef.current = id;
		},
		[],
	);

	const handleContainerMouseDown = useCallback(
		(event: React.MouseEvent<HTMLElement>) => {
			// Left button only
			if (event.button !== 0) return;

			const target = event.target as HTMLElement | null;
			// Do not hijack clicks on buttons, inputs, or draggable media thumbnails
			if (
				target?.closest(
					"button, input, textarea, [draggable='true'], [data-media-selection-toolbar]",
				)
			) {
				return;
			}

			const startX = event.clientX;
			const startY = event.clientY;
			const additive = event.ctrlKey || event.metaKey || event.shiftKey;
			const baseSelection = additive ? new Set(selectedIds) : new Set<string>();
			let didDrag = false;

			const handleMouseMove = (moveEvent: MouseEvent) => {
				const dx = moveEvent.clientX - startX;
				const dy = moveEvent.clientY - startY;
				if (!didDrag && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) {
					return;
				}
				didDrag = true;

				const rect: SelectionRect = {
					left: Math.min(startX, moveEvent.clientX),
					top: Math.min(startY, moveEvent.clientY),
					width: Math.abs(dx),
					height: Math.abs(dy),
				};
				setSelectionRect(rect);

				const next = new Set(baseSelection);
				for (const [id, el] of itemElementsRef.current.entries()) {
					const box = el.getBoundingClientRect();
					if (rectsIntersect(box, rect)) {
						next.add(id);
					}
				}
				setSelectedIds(next);
			};

			const handleMouseUp = () => {
				window.removeEventListener("mousemove", handleMouseMove);
				window.removeEventListener("mouseup", handleMouseUp);
				setSelectionRect(null);

				// Plain click on empty background clears selection
				if (!didDrag && !additive && !target?.closest("[data-media-item-id]")) {
					setSelectedIds(new Set());
					lastClickedIdRef.current = null;
				}
			};

			window.addEventListener("mousemove", handleMouseMove);
			window.addEventListener("mouseup", handleMouseUp);
		},
		[selectedIds],
	);

	const selectedItems = items.filter((item) => selectedIds.has(item.id));

	return {
		selectedIds,
		selectedItems,
		selectionRect,
		registerItemElement,
		handleItemClick,
		handleContainerMouseDown,
		selectAll,
		clearSelection,
	};
}
