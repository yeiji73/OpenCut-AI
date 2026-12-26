"use client";

import { Plus, Trash2, X } from "lucide-react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import type { SelectionRect } from "@/hooks/use-media-selection";

interface MediaSelectionToolbarProps {
	selectedCount: number;
	totalCount: number;
	onAddSelectedToTimeline: () => void;
	onDeleteSelected: () => void;
	onSelectAll: () => void;
	onClearSelection: () => void;
}

export function MediaSelectionToolbar({
	selectedCount,
	totalCount,
	onAddSelectedToTimeline,
	onDeleteSelected,
	onSelectAll,
	onClearSelection,
}: MediaSelectionToolbarProps) {
	if (selectedCount === 0) return null;

	return (
		<div
			data-media-selection-toolbar
			className="mb-2 flex flex-wrap items-center justify-between gap-1.5 rounded-md border border-primary/30 bg-primary/5 px-2 py-1.5 text-xs"
		>
			<div className="flex items-center gap-1.5">
				<span className="font-medium text-foreground">
					{selectedCount} selected
				</span>
				{selectedCount < totalCount && (
					<button
						type="button"
						onClick={onSelectAll}
						className="text-[11px] text-primary hover:underline"
					>
						Select all
					</button>
				)}
			</div>
			<div className="flex items-center gap-1">
				<Button
					size="sm"
					variant="default"
					className="h-6 gap-1 px-2 text-[11px]"
					onClick={onAddSelectedToTimeline}
				>
					<Plus className="size-3" />
					Add to Timeline
				</Button>
				<Button
					size="icon"
					variant="ghost"
					className="size-6 text-destructive hover:bg-destructive/10 hover:text-destructive"
					onClick={onDeleteSelected}
					title="Delete selected"
				>
					<Trash2 className="size-3.5" />
				</Button>
				<Button
					size="icon"
					variant="ghost"
					className="size-6"
					onClick={onClearSelection}
					title="Clear selection (Esc)"
				>
					<X className="size-3.5" />
				</Button>
			</div>
		</div>
	);
}

export function MediaSelectionBox({ rect }: { rect: SelectionRect | null }) {
	if (!rect || typeof document === "undefined") return null;

	return createPortal(
		<div
			className="pointer-events-none fixed z-50 rounded-[2px] border border-primary bg-primary/15"
			style={{
				left: `${rect.left}px`,
				top: `${rect.top}px`,
				width: `${rect.width}px`,
				height: `${rect.height}px`,
			}}
		/>,
		document.body,
	);
}
